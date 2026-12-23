import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import { ActorType, ImportJobStatus, ImportMatchStatus, ImportSourceType, Prisma, UsageType } from "@prisma/client";
import {
  auditedBusinessActionRead, businessActionNotFound, CONTACT_CSV_CAPABILITIES, MEETING_CSV_CAPABILITIES, MEETING_CSV_ROUTES,
  OPPORTUNITY_CSV_CAPABILITIES, refuseBusinessActionRole, resolveBusinessActionCaller, resolveDedicatedMeetingCaller,
  type BusinessActionRouteCaller, type DedicatedMeetingRefusalAudit,
} from "@/lib/ai-device/business-action-caller";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { classifyBusinessActionAccessToken } from "@/lib/ai-device/business-action-device";
import { writeAuditLog } from "@/lib/audit";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { canManageWorkspaceImports } from "@/lib/auth/import-governance";
import { readBrowserSessionForService } from "@/lib/auth/session";
import { requiresDedicatedMeetingImport, submitDedicatedMeetingImport } from "@/lib/imports/dedicated-meeting-import";
import { SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { canManageWorkspaceRecords } from "@/lib/auth/workspace-data-governance";
import { blocksNewProcessing, ensureWorkspaceCommercialFoundation, resolveAccessStateFromDates } from "@/lib/billing/foundation";
import { recordIdempotentUsageInTransaction } from "@/lib/billing/usage-ledger";
import { db } from "@/lib/db";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import { buildSuggestedMapping, createCsvCompany, getImportConfig, mapRows, parseCsv, parseDateValue } from "@/lib/imports";
import {
  meetingCsvActivityItemType, readMeetingCsvActivityPhase, stageMeetingCsvActivity, type MeetingCsvActivityPhase,
} from "@/lib/imports/meeting-csv-activity";
import {
  meetingCsvBlockerItemType, readMeetingCsvBlockerPhase, stageMeetingCsvBlockers, type MeetingCsvBlockerPhase,
} from "@/lib/imports/meeting-csv-blockers";
import {
  meetingCsvBriefingClock, meetingCsvBriefingItemType, meetingCsvBriefingKey, readMeetingCsvBriefingClock, readMeetingCsvBriefingPhase,
  stageMeetingCsvBriefing, type MeetingCsvBriefingPhase,
} from "@/lib/imports/meeting-csv-briefing";
import {
  meetingCsvCommitmentCalendar, meetingCsvCommitmentItemType, meetingCsvCommitmentKey, meetingCsvFollowupPlaceholder,
  readMeetingCsvCommitmentCalendar, readMeetingCsvCommitmentReceipt, serializeMeetingCsvCommitmentCalendar, stageMeetingCsvCommitments,
  type MeetingCsvCommitmentReceipt,
} from "@/lib/imports/meeting-csv-commitments";
import {
  meetingCsvDistillationItemType, meetingCsvDistillationKey, meetingCsvDistillationReceipt, projectMeetingCsvDistillation,
  readMeetingCsvDistillationReceipt, recoverMeetingCsvDistillationSubjects, stageMeetingCsvDistillationSubject,
  type MeetingCsvDistillationReceipt,
} from "@/lib/imports/meeting-csv-distillation";
import {
  meetingCsvFactLinksItemType, meetingCsvFactLinksKey, readMeetingCsvFactLinksReceipt, stageMeetingCsvFactLinks,
  type MeetingCsvFactLinksReceipt,
} from "@/lib/imports/meeting-csv-fact-links";
import {
  createMeetingCsvRow, InvalidMeetingCsvRow, meetingCsvErrors, meetingCsvMemoryPending, readMeetingCsvRow, type MeetingCsvIssue,
} from "@/lib/imports/meeting-csv-row";
import {
  meetingCsvSuggestionItemType, meetingCsvSuggestionKey, readMeetingCsvSuggestionReceipt, stageMeetingCsvDeterministicSuggestions,
  type MeetingCsvSuggestionReceipt,
} from "@/lib/imports/meeting-csv-suggestions";
import {
  meetingCsvSummaryItemType, meetingCsvSummaryKey, readMeetingCsvSummaryReceipt, stageMeetingCsvSummary, type MeetingCsvSummaryReceipt,
} from "@/lib/imports/meeting-csv-summary";
import {
  meetingCsvTimelineItemType, readMeetingCsvTimelinePhase, stageMeetingCsvTimeline, type MeetingCsvTimelinePhase,
} from "@/lib/imports/meeting-csv-timeline";
import {
  readMeetingCsvFactPhase, readMeetingCsvFactSource, stageMeetingCsvFacts, type MeetingCsvFactPhase,
} from "@/lib/imports/meeting-csv-facts";
import { bindMeetingCsvRow, prepareMeetingCsvRowWrite } from "@/lib/imports/meeting-csv-row-binding";
import { opportunityCsvErrors, readOpportunityCsvRow } from "@/lib/imports/opportunity-csv-row";
import { canManageWorkspaceMemory } from "@/lib/memory/permissions";
import { lockWorkspaceMeeting } from "@/lib/memory/meeting-write-lock";
import { dueDateHintKinds, overdueHintKindsAt } from "@/lib/memory/shared";

export type WorkspaceCsvType = "contacts" | "opportunities";
export type DurableCsvType = WorkspaceCsvType | "meetings";
const imports = {
  contacts: { prefix: "contact-csv", entityType: "contact", sourceName: "Contact CSV",
    targetType: "ContactCsvImportJob", capabilities: CONTACT_CSV_CAPABILITIES },
  opportunities: { prefix: "opportunity-csv", entityType: "opportunity", sourceName: "Opportunity CSV",
    targetType: "OpportunityCsvImportJob", capabilities: OPPORTUNITY_CSV_CAPABILITIES },
  meetings: { prefix: "meeting-csv", entityType: "meeting", sourceName: "Meeting CSV", targetType: "MeetingCsvImportJob", capabilities: MEETING_CSV_CAPABILITIES },
} as const;

export const isWorkspaceCsvType = (type: unknown): type is WorkspaceCsvType => type === "contacts" || type === "opportunities";

export function isWorkspaceCsvBrowserReference(type: DurableCsvType, operationKey: string, expectedHash: string) {
  const prefix = imports[type].prefix + ":";
  return (type === "contacts" && operationKey === prefix + expectedHash) ||
    (operationKey.startsWith(prefix) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationKey.slice(prefix.length)));
}

export function workspaceCsvEnabled(type: DurableCsvType) {
  if (type === "meetings") return process.env.HELM_MEETING_CSV_WEB_IMPORT === "1";
  return type === "contacts" ? process.env.HELM_CONTACT_CSV_WEB_IMPORT === "1"
    : process.env.HELM_OPPORTUNITY_CSV_WEB_IMPORT === "1";
}
const CONTACT_CSV_LIMIT_BYTES = 128 * 1024;
const csvContentHash = z.string().regex(/^[0-9a-f]{64}$/);
const contactCsvOperationKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const contactCsvInput = z.object({
  csvText: z.string().min(1).max(CONTACT_CSV_LIMIT_BYTES),
  mapping: z.record(z.string(), z.string()).optional(),
}).strict();
const contactCsvApplyInput = contactCsvInput.extend({
  operationKey: contactCsvOperationKey,
  expectedHash: csvContentHash,
});

const CONTACT_CSV_LIMIT_ROWS = 100;
const fieldLimit = 191;
const committedMatches = [ImportMatchStatus.CREATED, ImportMatchStatus.UPDATED] as const;
const rowErrors = [
  "missing_name", "value_too_long", "owner_unavailable", "company_ambiguous", "contact_unavailable", "row_failed", ...opportunityCsvErrors,
] as const;

type BatchError = "invalid_csv" | "invalid_operation" | "operation_conflict" | "not_found" | "forbidden" | "processing_closed" | "temporarily_unavailable";
type RowError = (typeof rowErrors)[number];
type Operation = keyof typeof CONTACT_CSV_CAPABILITIES;
type Tx = Prisma.TransactionClient;
export type WorkspaceCsvActor = { workspaceId: string; userId: string } & (
  { channel: "browser"; sessionId: string } | { channel: "cli"; connectionId: string; credential: string }
);
type Actor = WorkspaceCsvActor;
type Csv = { csvText: string; mapping?: Record<string, string> };
type CsvSubmission = Csv & { operationKey: string; expectedHash?: string };
type CsvRow = { rowNumber: number; mapped: Record<string, string> };
export type WorkspaceCsvResult = Awaited<ReturnType<typeof resultOf>>;

export class WorkspaceCsvError extends Error {
  constructor(readonly code: BatchError) { super(code); }
}
class InvalidCsvRow extends Error {
  constructor(readonly code: RowError) { super(code); }
}

function transaction<T>(work: (tx: Tx) => Promise<T>) {
  return runWithWriteConflictRetry(() => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: error => isWriteConflictError(error)
      || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"),
  });
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function prepare(type: DurableCsvType, input: Csv) {
  if (Buffer.byteLength(input.csvText) > CONTACT_CSV_LIMIT_BYTES) throw new WorkspaceCsvError("invalid_csv");
  let parsed: ReturnType<typeof parseCsv>;
  try { parsed = parseCsv(input.csvText, { requireClosedQuotes: true }); }
  catch { throw new WorkspaceCsvError("invalid_csv"); }
  const { headers, rows } = parsed;
  const fields = getImportConfig(type).fields.map(field => field.key);
  const chosen = input.mapping ?? buildSuggestedMapping(type, headers);
  if (!rows.length || rows.length > CONTACT_CSV_LIMIT_ROWS || headers.some(header => !header || header === "__ignore__")
      || new Set(headers.map(header => header.toLowerCase())).size !== headers.length
      || rows.some(row => row.length > headers.length)
      || Object.entries(chosen).some(([field, column]) => !fields.includes(field) ||
        (column !== "__ignore__" && !headers.includes(column)))) {
    throw new WorkspaceCsvError("invalid_csv");
  }
  const mapping = Object.fromEntries(fields.map(field => [field, chosen[field] ?? "__ignore__"]));
  return { contentHash: hash([input.csvText, mapping]), headers, mapping, rows: mapRows(headers, rows, mapping) };
}

function rowSizeIssue(mapped: CsvRow["mapped"]): RowError | null {
  return Object.values(mapped).some(value => value.length > fieldLimit) ? "value_too_long" : null;
}

function validateRow(type: WorkspaceCsvType, mapped: CsvRow["mapped"]): RowError | null {
  if (type === "contacts" && !mapped.name) return "missing_name";
  const issue = rowSizeIssue(mapped);
  if (issue) return issue;
  return type === "opportunities" ? readOpportunityCsvRow(mapped).error ?? null : null;
}

async function authorize(tx: Tx, actor: Actor, type: DurableCsvType, operation: Operation | "facts") {
  const now = new Date();
  if (actor.channel === "cli") {
    if (operation === "facts" && type !== "meetings") throw new WorkspaceCsvError("forbidden");
    const capability = imports[type].capabilities[operation === "facts" ? "import" : operation];
    const credential = await classifyBusinessActionAccessToken(actor.credential, { client: tx });
    if (!credential.ok || credential.workspaceId !== actor.workspaceId || credential.userId !== actor.userId
        || credential.connectionId !== actor.connectionId || !credential.scopes.includes(capability)) {
      throw new WorkspaceCsvError("forbidden");
    }
  } else {
    const session = await tx.authSession.findUnique({
      where: { id: actor.sessionId }, select: { activeWorkspaceId: true, userId: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= now || session.userId !== actor.userId
        || session.activeWorkspaceId !== actor.workspaceId) throw new WorkspaceCsvError("forbidden");
  }

  const membership = await tx.membership.findUnique({
    where: { workspaceId_userId: { workspaceId: actor.workspaceId, userId: actor.userId } },
    select: { role: true, status: true, accessScope: true, workspace: { select: { status: true } },
      user: { select: { name: true } } },
  });
  if (!membership || membership.status !== "ACTIVE" || membership.workspace.status !== "ACTIVE" || externalScopeOf(membership) !== null
      || !canManageWorkspaceImports(membership.role) || (type !== "contacts" && !canManageWorkspaceRecords(membership.role))
      || (type === "meetings" && !canManageWorkspaceMemory(membership.role))
      || (actor.channel === "cli" && !["OWNER", "ADMIN"].includes(membership.role))) {
    throw new WorkspaceCsvError("forbidden");
  }
  return membership.user.name;
}

export async function previewWorkspaceCsv(actor: Actor, type: WorkspaceCsvType, input: Csv) {
  await authorize(db, actor, type, "preview");
  const { contentHash, rows } = prepare(type, input);
  return { contentHash, totalRows: rows.length,
    rows: rows.map(({ rowNumber, mapped }) => ({ rowNumber, issue: validateRow(type, mapped) })) };
}

function browserScope(type: DurableCsvType, workspaceId: string, userId: string) {
  return hash([`browser-${imports[type].prefix}`, workspaceId, userId]);
}

export async function workspaceCsvBrowserBinding(type: DurableCsvType, sessionId: string | null) {
  if (!sessionId) throw new WorkspaceCsvError("forbidden");
  const session = await db.authSession.findUnique({
    where: { id: sessionId }, select: { activeWorkspaceId: true, userId: true },
  });
  if (!session?.activeWorkspaceId) throw new WorkspaceCsvError("forbidden");
  const actor = { channel: "browser", workspaceId: session.activeWorkspaceId, userId: session.userId, sessionId } as const;
  await authorize(db, actor, type, "preview");
  return { actor, scope: browserScope(type, actor.workspaceId, actor.userId) };
}

export async function previewWorkspaceCsvForBrowser(type: DurableCsvType, sessionId: string | null, input: Csv, english: boolean) {
  const { scope } = await workspaceCsvBrowserBinding(type, sessionId);
  const { contentHash, headers, mapping, rows } = prepare(type, input);
  const validation = rows.flatMap(({ rowNumber, mapped }) => {
    const issue = type === "meetings" ? meetingCsvIssue(mapped) : validateRow(type, mapped);
    if (!issue) return [];
    const messages = {
      missing_name: ["needs a contact name", "缺少联系人姓名"],
      value_too_long: ["contains a field that is too long", "字段过长"],
      missing_title: type === "meetings" ? ["needs a meeting title", "缺少会议标题"] : ["needs an opportunity title", "缺少商机标题"],
      invalid_date: ["has an invalid meeting date", "会议日期无效"],
      missing_notes: ["needs meeting notes", "缺少会议纪要"],
      invalid_type: ["has an invalid opportunity type", "商机类型无效"],
      invalid_stage: ["has an invalid opportunity stage", "商机阶段无效"],
      invalid_due_date: ["has an invalid due date", "截止日期无效"],
      invalid_priority: ["has an invalid priority", "优先级无效"],
    } as const;
    const message = issue in messages ? messages[issue as keyof typeof messages] : ["is invalid", "无效"];
    return [english ? `Row ${rowNumber} ${message[0]}` : `第 ${rowNumber} 行${message[1]}`];
  });
  const insights = type !== "meetings" && rows.some(({ mapped }) => mapped.companyName) ? [
    english ? "Company names are matched to companies in this workspace, or create a company if no match exists."
      : "公司名会关联本工作区的已有公司，无匹配时新建。",
  ] : [];
  return { headers, mapping, sampleRows: rows.slice(0, 5), totalRows: rows.length, validation, insights, contentHash, recoveryScope: scope };
}

const workspaceOwner = (actor: Actor, operationKey: string) => ({
  workspaceId: actor.workspaceId, createdByUserId: actor.userId, operationKey,
});
const sourceIdOf = (actor: Actor, type: DurableCsvType) => `${imports[type].prefix}:${hash([actor.workspaceId, actor.userId])}`;

function assertOperation(operationKey: string) {
  if (!contactCsvOperationKey.safeParse(operationKey).success) throw new WorkspaceCsvError("invalid_operation");
}

async function findJob(tx: Tx, actor: Actor, type: DurableCsvType, operationKey: string) {
  return tx.importJob.findFirst({
    where: {
      ...workspaceOwner(actor, operationKey), sourceId: sourceIdOf(actor, type),
      source: { workspaceId: actor.workspaceId, userId: actor.userId, sourceType: ImportSourceType.CSV, status: "CONNECTED" },
    },
  });
}

const meetingCsvInputContext = z.object({
  meetingStartsAt: z.array(z.string().nullable()),
  factsOverdueHints: z.array(z.array(z.enum(dueDateHintKinds))).optional(),
}).strict();

function readMeetingInputContext(summaryJson: string | null, totalRows: number) {
  try {
    const context = meetingCsvInputContext.parse(JSON.parse(summaryJson ?? "null"));
    if (context.meetingStartsAt.length !== totalRows ||
        (context.factsOverdueHints && context.factsOverdueHints.length !== totalRows)) throw new Error();
    const starts = context.meetingStartsAt.map(instant => {
      if (instant === null) return null;
      const date = new Date(instant);
      if (date.toISOString() !== instant) throw new Error();
      return date;
    });
    return { context, starts };
  } catch {
    throw new WorkspaceCsvError("processing_closed");
  }
}

function meetingInputContext(rows: CsvRow[]) {
  const starts = rows.map(row => parseDateValue(row.mapped.date));
  return {
    starts,
    meetingStartsAt: starts.map(start => start?.toISOString() ?? null),
    calendar: serializeMeetingCsvCommitmentCalendar(starts),
  };
}

async function begin(actor: Actor, type: DurableCsvType, operationKey: string, contentHash: string, rows: CsvRow[]) {
  return transaction(async tx => {
    await authorize(tx, actor, type, "import");
    const occupied = await tx.importJob.findUnique({
      where: { workspaceId_createdByUserId_operationKey: workspaceOwner(actor, operationKey) }, select: { sourceId: true },
    });
    if (occupied) {
      if (occupied.sourceId !== sourceIdOf(actor, type)) throw new WorkspaceCsvError("operation_conflict");
      const previous = await findJob(tx, actor, type, operationKey);
      if (!previous) throw new WorkspaceCsvError("forbidden");
      if (previous.contentHash !== contentHash) throw new WorkspaceCsvError("operation_conflict");
      return previous;
    }
    const state = await ensureWorkspaceCommercialFoundation(actor.workspaceId, new Date(), tx);
    if (!state || blocksNewProcessing(state)) throw new WorkspaceCsvError("processing_closed");
    const sourceId = sourceIdOf(actor, type);
    const source = await tx.importSource.upsert({
      where: { id: sourceId }, update: {},
      create: {
        id: sourceId, workspaceId: actor.workspaceId, userId: actor.userId, sourceType: ImportSourceType.CSV,
        sourceName: imports[type].sourceName, status: "CONNECTED",
      },
    });
    if (source.workspaceId !== actor.workspaceId || source.userId !== actor.userId || source.sourceType !== ImportSourceType.CSV
        || source.status !== "CONNECTED") {
      throw new WorkspaceCsvError("forbidden");
    }
    const meetingContext = type === "meetings" ? meetingInputContext(rows) : null;
    const job = await tx.importJob.create({
      data: {
        ...workspaceOwner(actor, operationKey), sourceId, contentHash, jobType: "INITIAL_IMPORT",
        status: ImportJobStatus.RUNNING, totalRecords: rows.length,
        // The original host's legacy date interpretation is part of the job.
        // A worker in another timezone must use these instants when retrying.
        ...(meetingContext && { summaryJson: JSON.stringify({ meetingStartsAt: meetingContext.meetingStartsAt }) }),
      },
    });
    if (meetingContext) {
      // The original web import hydrated the meeting on the same host. Preserve that host's actual deadlines.
      await tx.importItem.create({
        data: {
          ...meetingCsvCommitmentKey(job.id, meetingCsvCommitmentCalendar), workspaceId: actor.workspaceId,
          normalizedPayload: meetingContext.calendar, matchStatus: ImportMatchStatus.SKIPPED,
        },
      });
    }
    return job;
  });
}

async function assertProcessing(tx: Tx, workspaceId: string) {
  const [trial, billing] = await Promise.all([
    tx.trialState.findUnique({ where: { workspaceId } }),
    tx.billingAccount.findUnique({ where: { workspaceId }, select: { billingPeriodEndsAt: true } }),
  ]);
  if (!trial || blocksNewProcessing(resolveAccessStateFromDates({ ...trial, billingPeriodEndsAt: billing?.billingPeriodEndsAt }))) {
    throw new WorkspaceCsvError("processing_closed");
  }
}

const itemKey = (type: DurableCsvType, jobId: string, rowNumber: number) => ({
  importJobId: jobId, externalType: imports[type].entityType, externalId: String(rowNumber),
});
const wasCommitted = (state?: ImportMatchStatus) => committedMatches.some(value => value === state);

async function writeContactOrOpportunityRow(tx: Tx, actor: Actor, type: WorkspaceCsvType, mapped: CsvRow["mapped"]) {
  if (type === "contacts" && !mapped.name) throw new InvalidCsvRow("missing_name");
  const sizeError = rowSizeIssue(mapped);
  if (sizeError) throw new InvalidCsvRow(sizeError);
  const opportunity = type === "opportunities" ? readOpportunityCsvRow(mapped) : null;
  if (opportunity?.error) throw new InvalidCsvRow(opportunity.error);

  const { workspaceId } = actor;
  let ownerId: string | null = null;
  if (mapped.owner) {
    const candidates = await tx.membership.findMany({
      where: { workspaceId, status: "ACTIVE", user: { OR: [{ email: mapped.owner }, { name: mapped.owner }] } },
      select: { userId: true, accessScope: true }, take: 2,
    });
    if (candidates.length !== 1 || externalScopeOf(candidates[0]) !== null) throw new InvalidCsvRow("owner_unavailable");
    ownerId = candidates[0].userId;
  }

  const email = opportunity ? mapped.contactEmail : mapped.email;
  const contacts = email ? await tx.contact.findMany({
    where: { workspaceId, email }, select: { id: true, archivedAt: true, mergedIntoId: true }, take: 2,
  }) : [];
  const existing = contacts[0];
  if (contacts.length > 1 || existing?.archivedAt || existing?.mergedIntoId || (opportunity && email && !existing)) {
    throw new InvalidCsvRow("contact_unavailable");
  }

  const companies = mapped.companyName ? await tx.company.findMany({
    where: { workspaceId, name: mapped.companyName }, select: { id: true, name: true }, take: 2,
  }) : [];
  if (companies.length > 1) throw new InvalidCsvRow("company_ambiguous");
  const company = companies[0] ?? (mapped.companyName ? await createCsvCompany(tx, workspaceId, mapped.companyName) : null);
  const companyOutcome = company ? companies.length ? "company_linked" : "company_created" : null;
  let outcome;
  if (opportunity?.values) {
    const saved = await tx.opportunity.create({
      data: {
        ...opportunity.values, workspaceId, companyId: company?.id, ownerId,
        contacts: existing ? { connect: { id: existing.id } } : undefined,
      },
    });
    await tx.memoryEntry.create({
      data: {
        workspaceId, opportunityId: saved.id, companyId: company?.id, contactId: existing?.id,
        entityType: "OPPORTUNITY", memoryType: "SUMMARY",
        title: "机会已导入", content: `通过 CSV 导入创建机会：${saved.title}`, source: "CSV 导入",
      },
    });
    outcome = {
      mappedObjectType: "opportunity", mappedObjectId: saved.id, matchStatus: ImportMatchStatus.CREATED,
      normalizedPayload: JSON.stringify({ contactLinked: !!existing }), errorMessage: null, warningMessage: companyOutcome,
    };
  } else {
    const data = {
      name: mapped.name, phone: mapped.phone || null, title: mapped.title || null,
      companyId: company?.id ?? null, ownerId, tags: mapped.tags || null, lastInteractionAt: new Date(),
    };
    const contact = existing ? await tx.contact.update({ where: { id: existing.id, workspaceId }, data }) : await tx.contact.create({
      data: { ...data, workspaceId, email: mapped.email || null, relationshipWarmth: "WARM" },
    });
    await tx.memoryEntry.create({
      data: {
        workspaceId, contactId: contact.id, companyId: company?.id, entityType: "CONTACT", memoryType: "NOTE",
        title: "联系人已导入", content: `通过 CSV 导入补齐联系人：${contact.name}${company ? ` · ${company.name}` : ""}`,
        source: "CSV 导入",
      },
    });
    outcome = {
      mappedObjectType: "contact", mappedObjectId: contact.id, matchStatus: existing ? ImportMatchStatus.UPDATED : ImportMatchStatus.CREATED,
      errorMessage: null, warningMessage: companyOutcome,
    };
  }
  return outcome;
}

async function writeRow(tx: Tx, actor: Actor, type: DurableCsvType, jobId: string, { rowNumber, mapped }: CsvRow, meetingStart: Date | null) {
  const key = itemKey(type, jobId, rowNumber);
  const previous = await tx.importItem.findUnique({ where: { importJobId_externalType_externalId: key } });
  if (wasCommitted(previous?.matchStatus)) return;
  await assertProcessing(tx, actor.workspaceId);
  const outcome = type === "meetings" ? await createMeetingCsvRow(tx, actor.workspaceId, mapped, meetingStart, { jobId, rowNumber })
    : await writeContactOrOpportunityRow(tx, actor, type, mapped);
  await tx.importItem.upsert({
    where: { importJobId_externalType_externalId: key },
    create: { ...outcome, ...key, workspaceId: actor.workspaceId }, update: outcome,
  });
}

async function recordFailure(tx: Tx, actor: Actor, type: DurableCsvType, jobId: string, rowNumber: number, code: RowError | MeetingCsvIssue) {
  const key = itemKey(type, jobId, rowNumber);
  const previous = await tx.importItem.findUnique({ where: { importJobId_externalType_externalId: key } });
  if (wasCommitted(previous?.matchStatus)) return;
  const data = { matchStatus: ImportMatchStatus.SKIPPED, errorMessage: code };
  await tx.importItem.upsert({
    where: { importJobId_externalType_externalId: key },
    create: { ...data, ...key, workspaceId: actor.workspaceId }, update: data,
  });
}

type CsvJobRows = { id: string; workspaceId: string; totalRecords: number };

function storedRows(tx: Tx, type: DurableCsvType, job: CsvJobRows) {
  return tx.importItem.findMany({
    where: { importJobId: job.id, workspaceId: job.workspaceId, externalType: imports[type].entityType },
    select: { externalId: true, matchStatus: true, errorMessage: true, warningMessage: true, normalizedPayload: true, mappedObjectId: true },
  });
}

async function resultOf(tx: Tx, type: WorkspaceCsvType, job: CsvJobRows & { finishedAt: Date | null }) {
  const items = await storedRows(tx, type, job);
  const recorded = new Map(items.map(item => [Number(item.externalId), item]));
  const rows = Array.from({ length: job.totalRecords }, (_, index) => {
    const rowNumber = index + 2;
    const item = recorded.get(rowNumber);
    if (!item) return { rowNumber, status: "pending" } as const;
    if (wasCommitted(item.matchStatus)) {
      const company = item.warningMessage === "company_created" ? "created" : item.warningMessage === "company_linked" ? "linked" : null;
      return {
        rowNumber, status: item.matchStatus === ImportMatchStatus.CREATED ? "created" : "updated", company,
        ...(type === "opportunities" && { contactLinked: item.normalizedPayload === '{"contactLinked":true}' }),
      } as const;
    }
    const error = rowErrors.find(code => code === item.errorMessage) ?? "row_failed";
    return { rowNumber, status: "failed", error } as const;
  });
  const created = rows.filter(row => row.status === "created").length;
  const updated = rows.filter(row => row.status === "updated").length;
  const failed = rows.filter(row => row.status === "failed").length;
  const pending = job.totalRecords - created - updated - failed;
  const state = pending || !job.finishedAt ? "in_progress" : failed ? "partial" : "complete";
  return { state, totalRows: job.totalRecords, created, updated, failed, rows } as const;
}

async function finish(actor: Actor, type: WorkspaceCsvType, operationKey: string) {
  return transaction(async tx => {
    const actorName = await authorize(tx, actor, type, "import");
    const job = await findJob(tx, actor, type, operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    const ended = new Date();
    const result = await resultOf(tx, type, { ...job, finishedAt: ended });
    if (result.state === "in_progress") return result;
    await persistCsvCompletion(tx, actor, actorName, type, job, ended, result.created + result.updated, result.failed);
    return result;
  });
}

async function persistCsvCompletion(
  tx: Tx, actor: Actor, actorName: string, type: DurableCsvType,
  job: { id: string; finishedAt: Date | null }, ended: Date, successRecords: number, failedRecords: number,
) {
  if (!job.finishedAt) {
    await recordIdempotentUsageInTransaction(tx, {
      workspaceId: actor.workspaceId, userId: actor.userId, usageType: UsageType.CRM_IMPORT,
      operationKey: `${imports[type].prefix}:${job.id}`, sourcePage: "/imports", metadata: { importType: type, channel: "csv" },
    });
    await writeAuditLog({
      workspaceId: actor.workspaceId, userId: actor.userId, actor: actorName, actorType: ActorType.USER,
      actionType: "CSV_IMPORT_COMPLETED", targetType: imports[type].targetType, targetId: job.id,
      summary: `${imports[type].sourceName} import processed`, payload: { importType: type },
    }, { client: tx });
    await tx.eventLog.create({
      data: {
        workspaceId: actor.workspaceId, userId: actor.userId, eventName: "csv_import_completed", eventCategory: "import",
        targetType: imports[type].targetType, targetId: job.id, sourcePage: "/imports",
        metadata: JSON.stringify({ type }),
      },
    });
  }
  await tx.importJob.update({
    where: { id: job.id },
    data: { successRecords, failedRecords, finishedAt: job.finishedAt ?? ended, status: failedRecords ? "COMPLETED_WITH_WARNINGS" : "COMPLETED" },
  });
}

function isSettledMeetingCsv(job: { status: ImportJobStatus; finishedAt: Date | null }) {
  if (job.status === ImportJobStatus.COMPLETED || job.status === ImportJobStatus.COMPLETED_WITH_WARNINGS) {
    if (!job.finishedAt) throw new WorkspaceCsvError("processing_closed");
    return true;
  }
  if (job.finishedAt) throw new WorkspaceCsvError("processing_closed");
  return false;
}

async function applyCsvRows(actor: Actor, type: DurableCsvType, input: CsvSubmission) {
  assertOperation(input.operationKey);
  await authorize(db, actor, type, "import");
  const { contentHash, rows } = prepare(type, input);
  if (input.expectedHash !== undefined && input.expectedHash !== contentHash) throw new WorkspaceCsvError("operation_conflict");
  const job = await begin(actor, type, input.operationKey, contentHash, rows);
  if (type === "meetings" ? isSettledMeetingCsv(job) : job.status === ImportJobStatus.COMPLETED) return true;
  const meetingStarts = type === "meetings" ? readMeetingInputContext(job.summaryJson, job.totalRecords).starts : null;
  for (const [index, row] of rows.entries()) {
    try {
      await transaction(async tx => {
        await authorize(tx, actor, type, "import");
        const liveJob = await findJob(tx, actor, type, input.operationKey);
        if (!liveJob) throw new WorkspaceCsvError("not_found");
        if (type === "meetings" && isSettledMeetingCsv(liveJob)) return;
        await writeRow(tx, actor, type, job.id, row, meetingStarts?.[index] ?? null);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      const code = error instanceof InvalidCsvRow || error instanceof InvalidMeetingCsvRow ? error.code : "row_failed";
      await transaction(async tx => {
        await authorize(tx, actor, type, "import");
        const liveJob = await findJob(tx, actor, type, input.operationKey);
        if (!liveJob) throw new WorkspaceCsvError("not_found");
        if (type === "meetings" && isSettledMeetingCsv(liveJob)) return;
        await recordFailure(tx, actor, type, job.id, row.rowNumber, code);
      });
    }
  }
  return false;
}

export async function importWorkspaceCsv(actor: Actor, type: WorkspaceCsvType, input: CsvSubmission) {
  if (!await applyCsvRows(actor, type, input)) return finish(actor, type, input.operationKey);
  return transaction(async tx => {
    await authorize(tx, actor, type, "import");
    const recorded = await findJob(tx, actor, type, input.operationKey);
    if (!recorded) throw new WorkspaceCsvError("not_found");
    return resultOf(tx, type, recorded);
  });
}

function meetingCsvIssue(mapped: CsvRow["mapped"]) {
  try { readMeetingCsvRow(mapped, parseDateValue(mapped.date)); return null; }
  catch (error) {
    if (!(error instanceof InvalidMeetingCsvRow)) throw error;
    return error.code;
  }
}

export async function previewMeetingCsvRows(actor: Actor, input: Csv) {
  await authorize(db, actor, "meetings", "preview");
  const { contentHash, rows } = prepare("meetings", input);
  return { contentHash, totalRows: rows.length, rows: rows.map(({ rowNumber, mapped }) => ({ rowNumber, issue: meetingCsvIssue(mapped) })) };
}

export async function importMeetingCsvRows(actor: Actor, input: CsvSubmission & { expectedHash: string }) {
  await applyCsvRows(actor, "meetings", input);
  return meetingCsvResult(actor, input.operationKey, "import");
}

async function meetingCsvResult(
  actor: Actor, operationKey: string, operation: "import" | "result" | "facts" | "settle" | "submission_result" | "dedicated_submission", expectedHash?: string,
) {
  assertOperation(operationKey);
  return transaction(async tx => {
    const authorization = operation === "settle" ? "facts" : operation === "submission_result" ? "result" : operation === "dedicated_submission" ? "import" : operation;
    const actorName = await authorize(tx, actor, "meetings", authorization);
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    if (expectedHash !== undefined && job.contentHash !== expectedHash) throw new WorkspaceCsvError("operation_conflict");
    const [items, phaseReceipts] = await Promise.all([
      storedRows(tx, "meetings", job),
      tx.importItem.findMany({
        where: {
          importJobId: job.id, workspaceId: actor.workspaceId,
          externalType: { in: [
            meetingCsvBlockerItemType, meetingCsvCommitmentItemType, meetingCsvTimelineItemType, meetingCsvSuggestionItemType,
            meetingCsvSummaryItemType, meetingCsvFactLinksItemType, meetingCsvActivityItemType, meetingCsvDistillationItemType,
            meetingCsvBriefingItemType,
          ] },
          externalId: { notIn: [meetingCsvCommitmentCalendar, meetingCsvBriefingClock] },
        },
        select: { externalId: true, externalType: true, normalizedPayload: true },
      }),
    ]);
    const recorded = new Map(items.map(item => [Number(item.externalId), item]));
    const phaseRows = new Map(phaseReceipts.map(item => [`${item.externalType}:${item.externalId}`, item]));
    const rows = Array.from({ length: job.totalRecords }, (_, index) => {
      const rowNumber = index + 2;
      const item = recorded.get(rowNumber);
      if (!item) return { rowNumber, status: "pending" } as const;
      if (wasCommitted(item.matchStatus)) {
        const phase = readMeetingCsvFactPhase(item.normalizedPayload);
        if (!item.mappedObjectId || (!phase && item.normalizedPayload !== meetingCsvMemoryPending)) {
          throw new WorkspaceCsvError("processing_closed");
        }
        const receipt = phaseRows.get(`${meetingCsvBlockerItemType}:${rowNumber}`);
        const blockers = receipt && readMeetingCsvBlockerPhase(receipt.normalizedPayload);
        const commitmentReceipt = phaseRows.get(`${meetingCsvCommitmentItemType}:${rowNumber}`);
        const commitmentPhase = commitmentReceipt && readMeetingCsvCommitmentReceipt(commitmentReceipt.normalizedPayload)?.phase;
        const timelineReceipt = phaseRows.get(`${meetingCsvTimelineItemType}:${rowNumber}`);
        const timeline = timelineReceipt && readMeetingCsvTimelinePhase(timelineReceipt.normalizedPayload);
        const suggestionReceipt = phaseRows.get(`${meetingCsvSuggestionItemType}:${rowNumber}`);
        const suggestions = suggestionReceipt && readMeetingCsvSuggestionReceipt(suggestionReceipt.normalizedPayload)?.phase;
        const summaryReceipt = phaseRows.get(`${meetingCsvSummaryItemType}:${rowNumber}`);
        const summary = summaryReceipt && readMeetingCsvSummaryReceipt(summaryReceipt.normalizedPayload)?.phase;
        const factLinkReceipt = phaseRows.get(`${meetingCsvFactLinksItemType}:${rowNumber}`);
        const factLinks = factLinkReceipt && readMeetingCsvFactLinksReceipt(factLinkReceipt.normalizedPayload)?.phase;
        const activityReceipt = phaseRows.get(`${meetingCsvActivityItemType}:${rowNumber}`);
        const activity = activityReceipt && readMeetingCsvActivityPhase(activityReceipt.normalizedPayload);
        const distillationReceipt = phaseRows.get(`${meetingCsvDistillationItemType}:${rowNumber}`);
        const distillation = distillationReceipt && readMeetingCsvDistillationReceipt(distillationReceipt.normalizedPayload);
        const briefingReceipt = phaseRows.get(`${meetingCsvBriefingItemType}:${rowNumber}`);
        const briefing = briefingReceipt && readMeetingCsvBriefingPhase(briefingReceipt.normalizedPayload);
        if ((receipt && !blockers) || (commitmentReceipt && !commitmentPhase) || (timelineReceipt && !timeline)
            || (suggestionReceipt && !suggestions) || (summaryReceipt && !summary) || (factLinkReceipt && !factLinks)
            || (activityReceipt && !activity) || (distillationReceipt && !distillation) || (briefingReceipt && !briefing)) {
          throw new WorkspaceCsvError("processing_closed");
        }
        const nextAction = commitmentPhase?.stage === "owner_changed" || commitmentPhase?.stage === "owner_unproven"
          ? "review_meeting_owner" as const
          : commitmentPhase?.stage === "calendar_unproven" ? "review_meeting_deadlines" as const
            : commitmentPhase?.stage === "confirmation_source_unproven" ? "review_meeting_confirmations" as const : undefined;
        return { rowNumber, status: "created", meetingRef: item.mappedObjectId, memoryStage: phase?.memoryStage ?? "pending",
          ...(phase?.memoryStage === "facts_ready" && { facts: phase.facts }),
          ...(blockers && { blockers }),
          ...(commitmentPhase && commitmentPhase.stage !== "pending" && {
            commitments: { ...commitmentPhase, ...(nextAction && { nextAction }) },
          }),
          ...(timeline && { timeline: {
            ...timeline, ...(timeline.stage === "contact_unproven" && { nextAction: "review_meeting_contact" as const }),
          } }),
          ...(suggestions && suggestions.stage !== "pending" && { suggestions: {
            ...suggestions,
            ...(suggestions.stage === "contact_unproven" && { nextAction: "review_meeting_contact" as const }),
            ...(["original_actions_missing", "context_unproven", "context_changed"].includes(suggestions.stage)
              && { nextAction: "review_meeting_suggestions" as const }),
          } }),
          ...(summary && summary.stage !== "pending" && { summary: {
            ...summary, ...(summary.stage === "summary_unproven" && { nextAction: "review_meeting_summary" as const }),
          } }),
          ...(factLinks && factLinks.stage !== "pending" && { factLinks: {
            ...factLinks, ...((factLinks.stage === "facts_changed" || factLinks.stage === "selection_unproven")
              && { nextAction: "review_meeting_fact_links" as const }),
          } }),
          ...(activity && { activity }),
          ...(distillation?.started && { distillation: projectMeetingCsvDistillation(distillation) }),
          ...(briefing && { briefing: briefing.stage === "ready"
            ? { stage: briefing.stage, disposition: briefing.disposition, briefingRef: briefing.snapshotId }
            : { ...briefing, ...(briefing.stage === "link_unproven" && { nextAction: "review_meeting_briefing" as const }) } }),
        } as const;
      }
      return { rowNumber, status: "failed", error: meetingCsvErrors.find(code => code === item.errorMessage) ?? "row_failed" } as const;
    });
    const created = rows.filter(row => row.status === "created").length;
    const failed = rows.filter(row => row.status === "failed").length;
    const settled = isSettledMeetingCsv(job);
    if (settled && (created !== job.successRecords || failed !== job.failedRecords || created + failed !== job.totalRecords)) {
      throw new WorkspaceCsvError("processing_closed");
    }
    const ready = operation === "settle" && rows.every(row => {
      if (row.status === "failed") {
        const item = recorded.get(row.rowNumber);
        return item?.matchStatus === ImportMatchStatus.SKIPPED
          && meetingCsvErrors.some(code => code !== "row_failed" && code === item.errorMessage);
      }
      return row.status === "created" && row.memoryStage === "facts_ready"
        && row.blockers?.stage === "ready" && row.commitments?.stage === "ready"
        && row.timeline?.stage === "ready" && row.suggestions?.stage === "ready"
        && row.summary?.stage === "ready" && row.factLinks?.stage === "ready"
        && row.activity?.stage === "ready" && row.distillation?.stage === "ready"
        && row.briefing?.stage === "ready";
    });
    if (!settled && ready) {
      if (job.status !== ImportJobStatus.RUNNING) throw new WorkspaceCsvError("processing_closed");
      await assertProcessing(tx, actor.workspaceId);
      await persistCsvCompletion(tx, actor, actorName, "meetings", job, new Date(), created, failed);
    }
    const finished = settled || ready;
    const state = finished ? (failed ? "partial" : "complete")
      : operation !== "settle" && operation !== "submission_result" && operation !== "dedicated_submission" && failed === job.totalRecords ? "partial" : "in_progress";
    return { state, totalRows: job.totalRecords, created, memoryPending: finished ? 0 : created, failed, rows } as const;
  });
}

export function settleMeetingCsvImport(actor: Actor, operationKey: string) {
  return meetingCsvResult(actor, operationKey, "settle");
}

export function readMeetingCsvImportResult(actor: Actor, operationKey: string, expectedHash?: string) {
  return meetingCsvResult(actor, operationKey, "submission_result", expectedHash);
}

export type MeetingCsvImportReceipt = Awaited<ReturnType<typeof readMeetingCsvImportResult>>;

export async function runMeetingCsvImport(actor: Actor, input: CsvSubmission & { expectedHash: string }, request?: Request) {
  if (requiresDedicatedMeetingImport()) {
    if (!request || request.signal.aborted) throw new WorkspaceCsvError("temporarily_unavailable");
    const response = await submitDedicatedMeetingImport(request, actor.channel === "browser" ? "web" : "cli")
      .catch(() => { throw new WorkspaceCsvError("temporarily_unavailable"); });
    await response.body?.cancel();
    switch (response.status) {
      case 200: return meetingCsvResult(actor, input.operationKey, "dedicated_submission", input.expectedHash);
      case 400: throw new WorkspaceCsvError("invalid_csv");
      case 403: throw new WorkspaceCsvError("forbidden");
      case 404: throw new WorkspaceCsvError("not_found");
      case 409: throw new WorkspaceCsvError("operation_conflict");
      default: throw new WorkspaceCsvError("temporarily_unavailable");
    }
  }
  if (await applyCsvRows(actor, "meetings", input)) return settleMeetingCsvImport(actor, input.operationKey);
  for (const stage of [
    runMeetingCsvFactStage, runMeetingCsvCommitmentStage, runMeetingCsvBlockerStage, runMeetingCsvTimelineStage,
    runMeetingCsvDeterministicSuggestionStage, runMeetingCsvSummaryStage, runMeetingCsvFactLinksStage,
    runMeetingCsvActivityStage, runMeetingCsvDistillationStage, runMeetingCsvBriefingStage,
  ]) await stage(actor, input.operationKey);
  return settleMeetingCsvImport(actor, input.operationKey);
}

async function openMeetingMemoryRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const actorName = await authorize(tx, actor, "meetings", "facts");
  const job = await findJob(tx, actor, "meetings", operationKey);
  if (job?.id !== jobId) throw new WorkspaceCsvError("not_found");
  if (isSettledMeetingCsv(job)) return null;
  const item = await tx.importItem.findFirst({
    where: { ...itemKey("meetings", jobId, rowNumber), workspaceId: actor.workspaceId },
    select: { id: true, matchStatus: true, mappedObjectId: true, normalizedPayload: true },
  });
  if (!item || !wasCommitted(item.matchStatus)) return null;
  const phase = readMeetingCsvFactPhase(item.normalizedPayload);
  if (!phase || !item.mappedObjectId) throw new WorkspaceCsvError("processing_closed");
  return { item, meetingId: item.mappedObjectId, phase, actorName };
}

async function openMeetingFactRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  return row?.phase.memoryStage === "facts_ready" || row?.phase.memoryStage === "source_changed" ? null : row;
}

async function advanceMeetingFactRow(
  tx: Tx, item: { id: string; normalizedPayload: string | null }, next: MeetingCsvFactPhase,
) {
  const changed = await tx.importItem.updateMany({
    where: { id: item.id, normalizedPayload: item.normalizedPayload },
    data: { normalizedPayload: JSON.stringify(next) },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvFactStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const run = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    if (isSettledMeetingCsv(job)) return null;
    const { context, starts } = readMeetingInputContext(job.summaryJson, job.totalRecords);
    if (context.factsOverdueHints) return { job, overdueHints: context.factsOverdueHints };
    await assertProcessing(tx, actor.workspaceId);
    // Freeze the first run's local calendar and scoring time for every row, including rows still awaiting import.
    const now = Date.now();
    const overdueHints = starts.map(start => start ? overdueHintKindsAt(start, now) : []);
    await tx.importJob.update({
      where: { id: job.id },
      data: { summaryJson: JSON.stringify({ ...context, factsOverdueHints: overdueHints }) },
    });
    return { job, overdueHints };
  });
  if (!run) return meetingCsvResult(actor, operationKey, "facts");
  const { job, overdueHints } = run;
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingFactRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const { sourceRevision } = row.phase;
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== sourceRevision) {
          await advanceMeetingFactRow(tx, row.item, { memoryStage: "source_changed", sourceRevision });
          return;
        }
        const { counts: facts, sourceFacts, distillationSubjects } = await stageMeetingCsvFacts(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id, overdueHints[rowNumber - 2],
        );
        const receipt: MeetingCsvFactLinksReceipt = { sourceFacts, phase: { stage: "pending" } };
        await tx.importItem.create({
          data: { ...meetingCsvFactLinksKey(job.id, rowNumber), workspaceId: actor.workspaceId,
            normalizedPayload: JSON.stringify(receipt), matchStatus: ImportMatchStatus.SKIPPED },
        });
        await tx.importItem.create({
          data: { ...meetingCsvDistillationKey(job.id, rowNumber), workspaceId: actor.workspaceId,
            normalizedPayload: JSON.stringify(meetingCsvDistillationReceipt(distillationSubjects)), matchStatus: ImportMatchStatus.SKIPPED },
        });
        await advanceMeetingFactRow(tx, row.item, { memoryStage: "facts_ready", sourceRevision, facts });
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingFactRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await advanceMeetingFactRow(tx, row.item, { memoryStage: "facts_failed", sourceRevision: row.phase.sourceRevision });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

const meetingBlockerKey = (jobId: string, rowNumber: number) => ({
  importJobId: jobId, externalType: meetingCsvBlockerItemType, externalId: String(rowNumber),
});

async function openMeetingBlockerRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingBlockerKey(jobId, rowNumber);
  const receipt = await tx.importItem.findUnique({
    where: { importJobId_externalType_externalId: key },
    select: { id: true, workspaceId: true, normalizedPayload: true },
  });
  if (receipt) {
    const phase = readMeetingCsvBlockerPhase(receipt.normalizedPayload);
    if (receipt.workspaceId !== actor.workspaceId || !phase) throw new WorkspaceCsvError("processing_closed");
    if (phase.stage !== "failed") return null;
  }
  return { ...row, receipt, key };
}

async function recordMeetingBlockerPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingBlockerRow>>>, phase: MeetingCsvBlockerPhase,
) {
  const normalizedPayload = JSON.stringify(phase);
  if (!row.receipt) {
    // Older readers only load the base meeting item type.
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.receipt.id, workspaceId, normalizedPayload: row.receipt.normalizedPayload },
    data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvBlockerStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingBlockerRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingBlockerPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const counts = await stageMeetingCsvBlockers(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id,
        );
        await recordMeetingBlockerPhase(tx, actor.workspaceId, row, { stage: "ready", ...counts });
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingBlockerRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingBlockerPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingCommitmentRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvCommitmentKey(jobId, rowNumber);
  const item = await tx.importItem.findUnique({
    where: { importJobId_externalType_externalId: key },
    select: { id: true, workspaceId: true, normalizedPayload: true },
  });
  const previous = item && readMeetingCsvCommitmentReceipt(item.normalizedPayload);
  if (item && (item.workspaceId !== actor.workspaceId || !previous)) throw new WorkspaceCsvError("processing_closed");
  if (previous && previous.phase.stage !== "pending" && previous.phase.stage !== "failed") return null;
  return { ...row, commitmentItem: item, originalOwnerId: previous?.ownerId, confirmationsAuthored: previous?.confirmationsAuthored, key };
}

async function recordMeetingCommitmentPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingCommitmentRow>>>,
  phase: MeetingCsvCommitmentReceipt["phase"],
) {
  const normalizedPayload = JSON.stringify({
    ownerId: row.originalOwnerId, confirmationsAuthored: row.confirmationsAuthored, phase,
  } satisfies MeetingCsvCommitmentReceipt);
  if (!row.commitmentItem) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.commitmentItem.id, workspaceId, normalizedPayload: row.commitmentItem.normalizedPayload },
    data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvCommitmentStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const run = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    if (isSettledMeetingCsv(job)) return null;
    const key = meetingCsvCommitmentKey(job.id, meetingCsvCommitmentCalendar);
    const prior = await tx.importItem.findUnique({
      where: { importJobId_externalType_externalId: key },
      select: { id: true, workspaceId: true, normalizedPayload: true },
    });
    if (prior && prior.workspaceId !== actor.workspaceId) throw new WorkspaceCsvError("processing_closed");
    const calendar = prior ? readMeetingCsvCommitmentCalendar(prior.normalizedPayload)
      : { referenceTime: null, deadlines: Array.from({ length: job.totalRecords }, () => null) };
    if (!calendar || calendar.deadlines.length !== job.totalRecords) throw new WorkspaceCsvError("processing_closed");
    if (calendar.referenceTime !== null) return { job, deadlines: calendar.deadlines, referenceTime: calendar.referenceTime };
    await assertProcessing(tx, actor.workspaceId);
    const referenceTime = Date.now();
    const normalizedPayload = JSON.stringify({ ...calendar, referenceTime });
    if (prior) {
      const changed = await tx.importItem.updateMany({
        where: { id: prior.id, workspaceId: actor.workspaceId, normalizedPayload: prior.normalizedPayload }, data: { normalizedPayload },
      });
      if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
    } else {
      await tx.importItem.create({
        data: { ...key, workspaceId: actor.workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED },
      });
    }
    return { job, deadlines: calendar.deadlines, referenceTime };
  });
  if (!run) return meetingCsvResult(actor, operationKey, "facts");
  const { job, deadlines, referenceTime } = run;
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingCommitmentRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingCommitmentPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        if (row.confirmationsAuthored === undefined && source.meeting.note.confirmations === meetingCsvFollowupPlaceholder) {
          await recordMeetingCommitmentPhase(tx, actor.workspaceId, row, { stage: "confirmation_source_unproven" });
          return;
        }
        const phase = await stageMeetingCsvCommitments(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id,
          { originalOwnerId: row.originalOwnerId, confirmationsAuthored: row.confirmationsAuthored ?? true,
            deadlines: deadlines[rowNumber - 2], referenceTime },
        );
        await recordMeetingCommitmentPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingCommitmentRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingCommitmentPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingTimelineRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = { importJobId: jobId, externalType: meetingCsvTimelineItemType, externalId: String(rowNumber) };
  const items = await tx.importItem.findMany({
    where: { importJobId: jobId, externalId: key.externalId, workspaceId: actor.workspaceId,
      externalType: { in: [meetingCsvBlockerItemType, meetingCsvCommitmentItemType, meetingCsvTimelineItemType] } },
    select: { id: true, externalType: true, normalizedPayload: true },
  });
  const blocker = items.find(item => item.externalType === meetingCsvBlockerItemType);
  const commitment = items.find(item => item.externalType === meetingCsvCommitmentItemType);
  const previous = items.find(item => item.externalType === meetingCsvTimelineItemType);
  if (previous) {
    const phase = readMeetingCsvTimelinePhase(previous.normalizedPayload);
    if (!phase) throw new WorkspaceCsvError("processing_closed");
    if (phase.stage !== "failed") return null;
  }
  if (!blocker || readMeetingCsvBlockerPhase(blocker.normalizedPayload)?.stage !== "ready"
      || !commitment || readMeetingCsvCommitmentReceipt(commitment.normalizedPayload)?.phase.stage !== "ready") return null;
  return { ...row, previous, key };
}

async function recordMeetingTimelinePhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingTimelineRow>>>, phase: MeetingCsvTimelinePhase,
) {
  const normalizedPayload = JSON.stringify(phase);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvTimelineStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingTimelineRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingTimelinePhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const timeline = await stageMeetingCsvTimeline(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id,
        );
        await recordMeetingTimelinePhase(tx, actor.workspaceId, row, timeline);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingTimelineRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingTimelinePhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingSuggestionRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvSuggestionKey(jobId, rowNumber);
  const items = await tx.importItem.findMany({
    where: { importJobId: jobId, externalId: key.externalId, workspaceId: actor.workspaceId,
      externalType: { in: [meetingCsvBlockerItemType, meetingCsvCommitmentItemType, meetingCsvSuggestionItemType] } },
    select: { id: true, externalType: true, normalizedPayload: true },
  });
  const blocker = items.find(item => item.externalType === meetingCsvBlockerItemType);
  const commitmentItem = items.find(item => item.externalType === meetingCsvCommitmentItemType);
  const previous = items.find(item => item.externalType === meetingCsvSuggestionItemType);
  const suggestions = previous && readMeetingCsvSuggestionReceipt(previous.normalizedPayload);
  if (previous && !suggestions) throw new WorkspaceCsvError("processing_closed");
  if (suggestions && suggestions.phase.stage !== "pending" && suggestions.phase.stage !== "failed") return null;
  const commitment = commitmentItem ? readMeetingCsvCommitmentReceipt(commitmentItem.normalizedPayload) : null;
  const prerequisitesReady = commitment?.phase.stage === "ready" && Boolean(blocker && readMeetingCsvBlockerPhase(blocker.normalizedPayload)?.stage === "ready");
  return { ...row, previous, key, origin: suggestions?.origin, commitment: commitment ?? undefined, prerequisitesReady };
}

async function recordMeetingSuggestionPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingSuggestionRow>>>,
  phase: MeetingCsvSuggestionReceipt["phase"],
) {
  const normalizedPayload = JSON.stringify({ origin: row.origin, phase } satisfies MeetingCsvSuggestionReceipt);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvDeterministicSuggestionStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingSuggestionRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const locked = await lockWorkspaceMeeting(tx, actor.workspaceId, row.meetingId);
        const source = locked ? await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId) : null;
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingSuggestionPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const phase = await stageMeetingCsvDeterministicSuggestions(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id, row,
        );
        if (phase) await recordMeetingSuggestionPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingSuggestionRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingSuggestionPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingSummaryRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvSummaryKey(jobId, rowNumber);
  const previous = await tx.importItem.findFirst({
    where: { ...key, workspaceId: actor.workspaceId }, select: { id: true, normalizedPayload: true },
  });
  const receipt = previous && readMeetingCsvSummaryReceipt(previous.normalizedPayload);
  if (previous && !receipt) throw new WorkspaceCsvError("processing_closed");
  if (receipt && receipt.phase.stage !== "pending" && receipt.phase.stage !== "failed") return null;
  return { ...row, previous, key, initialMeetingUpdatedAt: receipt?.initialMeetingUpdatedAt };
}

async function recordMeetingSummaryPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingSummaryRow>>>,
  phase: MeetingCsvSummaryReceipt["phase"],
) {
  const normalizedPayload = JSON.stringify({ initialMeetingUpdatedAt: row.initialMeetingUpdatedAt, phase } satisfies MeetingCsvSummaryReceipt);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvSummaryStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingSummaryRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingSummaryPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const phase = await stageMeetingCsvSummary(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id, row.initialMeetingUpdatedAt,
        );
        await recordMeetingSummaryPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingSummaryRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingSummaryPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingFactLinksRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvFactLinksKey(jobId, rowNumber);
  const previous = await tx.importItem.findFirst({
    where: { ...key, workspaceId: actor.workspaceId }, select: { id: true, normalizedPayload: true },
  });
  const receipt = previous && readMeetingCsvFactLinksReceipt(previous.normalizedPayload);
  if (previous && !receipt) throw new WorkspaceCsvError("processing_closed");
  if (receipt && receipt.phase.stage !== "pending" && receipt.phase.stage !== "failed") return null;
  return { ...row, previous, key, sourceFacts: receipt?.sourceFacts };
}

async function recordMeetingFactLinksPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingFactLinksRow>>>,
  phase: MeetingCsvFactLinksReceipt["phase"],
) {
  const normalizedPayload = JSON.stringify({ sourceFacts: row.sourceFacts, phase } satisfies MeetingCsvFactLinksReceipt);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvFactLinksStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingFactLinksRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const locked = await lockWorkspaceMeeting(tx, actor.workspaceId, row.meetingId);
        const source = locked ? await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId) : null;
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingFactLinksPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const phase = await stageMeetingCsvFactLinks(
          tx, row.meetingId, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id, row.sourceFacts,
        );
        await recordMeetingFactLinksPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingFactLinksRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingFactLinksPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingActivityRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = { importJobId: jobId, externalType: meetingCsvActivityItemType, externalId: String(rowNumber) };
  const previous = await tx.importItem.findFirst({
    where: { ...key, workspaceId: actor.workspaceId }, select: { id: true, normalizedPayload: true },
  });
  const phase = previous && readMeetingCsvActivityPhase(previous.normalizedPayload);
  if (previous && !phase) throw new WorkspaceCsvError("processing_closed");
  if (phase && phase.stage !== "failed") return null;
  return { ...row, previous, key };
}

async function recordMeetingActivityPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingActivityRow>>>, phase: MeetingCsvActivityPhase,
) {
  const normalizedPayload = JSON.stringify(phase);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvActivityStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingActivityRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingActivityPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const phase = await stageMeetingCsvActivity(
          tx, source, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id,
        );
        await recordMeetingActivityPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingActivityRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingActivityPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingDistillationRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvDistillationKey(jobId, rowNumber);
  const previous = await tx.importItem.findFirst({
    where: { ...key, workspaceId: actor.workspaceId }, select: { id: true, normalizedPayload: true },
  });
  const receipt = previous && readMeetingCsvDistillationReceipt(previous.normalizedPayload);
  if (previous && !receipt) throw new WorkspaceCsvError("processing_closed");
  return { ...row, key, previous, receipt };
}

async function recordMeetingDistillationReceipt(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingDistillationRow>>>,
  receipt: MeetingCsvDistillationReceipt,
) {
  const normalizedPayload = JSON.stringify(receipt);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvDistillationStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const job = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    return job;
  });
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    const indices = await transaction(async tx => {
      const row = await openMeetingDistillationRow(tx, actor, operationKey, job.id, rowNumber);
      if (!row) return [];
      let receipt = row.receipt;
      if (!receipt?.started) {
        await assertProcessing(tx, actor.workspaceId);
        const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          receipt = { subjects: receipt?.subjects ?? [], stopReason: "source_changed", started: true };
        } else {
          receipt = { ...(receipt ?? meetingCsvDistillationReceipt(
            await recoverMeetingCsvDistillationSubjects(tx, actor.workspaceId, source, job.id, rowNumber),
          )), started: true };
        }
        await recordMeetingDistillationReceipt(tx, actor.workspaceId, row, receipt);
      }
      return receipt.stopReason ? [] : receipt.subjects.flatMap((subject, index) => subject.progress.state === "ready" ? [] : [index]);
    });
    for (const index of indices) {
      try {
        await transaction(async tx => {
          const row = await openMeetingDistillationRow(tx, actor, operationKey, job.id, rowNumber);
          const receipt = row?.receipt;
          const subject = receipt?.subjects[index];
          if (!row || !receipt || receipt.stopReason || !subject || subject.progress.state === "ready") return;
          await assertProcessing(tx, actor.workspaceId);
          const source = await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
          if (!source || source.revision !== row.phase.sourceRevision) {
            await recordMeetingDistillationReceipt(tx, actor.workspaceId, row, { ...receipt, stopReason: "source_changed" });
            return;
          }
          subject.progress = await stageMeetingCsvDistillationSubject(
            tx, row.item.id, index, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, subject,
          );
          await recordMeetingDistillationReceipt(tx, actor.workspaceId, row, receipt);
        });
      } catch (error) {
        if (error instanceof WorkspaceCsvError) throw error;
        await transaction(async tx => {
          const row = await openMeetingDistillationRow(tx, actor, operationKey, job.id, rowNumber);
          const receipt = row?.receipt;
          const subject = receipt?.subjects[index];
          if (!row || !receipt || receipt.stopReason || !subject || subject.progress.state === "ready") return;
          subject.progress = { state: "failed" };
          await recordMeetingDistillationReceipt(tx, actor.workspaceId, row, receipt);
        });
      }
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

async function openMeetingBriefingRow(tx: Tx, actor: Actor, operationKey: string, jobId: string, rowNumber: number) {
  const row = await openMeetingMemoryRow(tx, actor, operationKey, jobId, rowNumber);
  if (row?.phase.memoryStage !== "facts_ready") return null;
  const key = meetingCsvBriefingKey(jobId, rowNumber);
  const previous = await tx.importItem.findFirst({
    where: { ...key, workspaceId: actor.workspaceId }, select: { id: true, normalizedPayload: true },
  });
  const phase = previous && readMeetingCsvBriefingPhase(previous.normalizedPayload);
  if (previous && !phase) throw new WorkspaceCsvError("processing_closed");
  if (phase && phase.stage !== "failed") return null;
  const inputs = await tx.importItem.findMany({
    where: {
      workspaceId: actor.workspaceId, importJobId: jobId, externalId: String(rowNumber),
      externalType: { in: [meetingCsvBlockerItemType, meetingCsvCommitmentItemType, meetingCsvSummaryItemType] },
    },
    select: { externalType: true, normalizedPayload: true },
  });
  const phases = new Map(inputs.map(input => [input.externalType, input.normalizedPayload]));
  if (readMeetingCsvBlockerPhase(phases.get(meetingCsvBlockerItemType) ?? null)?.stage !== "ready"
      || readMeetingCsvCommitmentReceipt(phases.get(meetingCsvCommitmentItemType) ?? null)?.phase.stage !== "ready"
      || readMeetingCsvSummaryReceipt(phases.get(meetingCsvSummaryItemType) ?? null)?.phase.stage !== "ready") return null;
  return { ...row, key, previous };
}

async function recordMeetingBriefingPhase(
  tx: Tx, workspaceId: string, row: NonNullable<Awaited<ReturnType<typeof openMeetingBriefingRow>>>, phase: MeetingCsvBriefingPhase,
) {
  const normalizedPayload = JSON.stringify(phase);
  if (!row.previous) {
    await tx.importItem.create({ data: { ...row.key, workspaceId, normalizedPayload, matchStatus: ImportMatchStatus.SKIPPED } });
    return;
  }
  const changed = await tx.importItem.updateMany({
    where: { id: row.previous.id, workspaceId, normalizedPayload: row.previous.normalizedPayload }, data: { normalizedPayload },
  });
  if (changed.count !== 1) throw new WorkspaceCsvError("processing_closed");
}

export async function runMeetingCsvBriefingStage(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  const run = await transaction(async tx => {
    await authorize(tx, actor, "meetings", "facts");
    const job = await findJob(tx, actor, "meetings", operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    if (isSettledMeetingCsv(job)) return null;
    const key = meetingCsvBriefingKey(job.id, meetingCsvBriefingClock);
    const clock = await tx.importItem.findFirst({
      where: { ...key, workspaceId: actor.workspaceId }, select: { normalizedPayload: true },
    });
    if (clock) {
      const referenceTime = readMeetingCsvBriefingClock(clock.normalizedPayload);
      if (!referenceTime) throw new WorkspaceCsvError("processing_closed");
      return { job, referenceTime };
    }
    await assertProcessing(tx, actor.workspaceId);
    const [stamp] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
    if (!(stamp?.now instanceof Date)) throw new WorkspaceCsvError("processing_closed");
    await tx.importItem.create({
      data: { ...key, workspaceId: actor.workspaceId, normalizedPayload: stamp.now.toISOString(), matchStatus: ImportMatchStatus.SKIPPED },
    });
    return { job, referenceTime: stamp.now };
  });
  if (!run) return meetingCsvResult(actor, operationKey, "facts");
  const { job, referenceTime } = run;
  for (let rowNumber = 2; rowNumber < job.totalRecords + 2; rowNumber++) {
    try {
      await transaction(async tx => {
        const row = await openMeetingBriefingRow(tx, actor, operationKey, job.id, rowNumber);
        if (!row) return;
        await assertProcessing(tx, actor.workspaceId);
        const locked = await lockWorkspaceMeeting(tx, actor.workspaceId, row.meetingId);
        const source = locked && await readMeetingCsvFactSource(tx, actor.workspaceId, row.meetingId);
        if (!source || source.revision !== row.phase.sourceRevision) {
          await recordMeetingBriefingPhase(tx, actor.workspaceId, row, { stage: "source_changed" });
          return;
        }
        const phase = await stageMeetingCsvBriefing(
          tx, row.meetingId, referenceTime, { workspaceId: actor.workspaceId, userId: actor.userId, name: row.actorName }, row.item.id,
        );
        await recordMeetingBriefingPhase(tx, actor.workspaceId, row, phase);
      });
    } catch (error) {
      if (error instanceof WorkspaceCsvError) throw error;
      await transaction(async tx => {
        const row = await openMeetingBriefingRow(tx, actor, operationKey, job.id, rowNumber);
        if (row) await recordMeetingBriefingPhase(tx, actor.workspaceId, row, { stage: "failed" });
      });
    }
  }
  return meetingCsvResult(actor, operationKey, "facts");
}

export function readMeetingCsvProgress(actor: Actor, operationKey: string) {
  return meetingCsvResult(actor, operationKey, "result");
}

export async function readWorkspaceCsvResult(actor: Actor, type: WorkspaceCsvType, operationKey: string, expectedHash?: string) {
  assertOperation(operationKey);
  return transaction(async tx => {
    await authorize(tx, actor, type, "result");
    const job = await findJob(tx, actor, type, operationKey);
    if (!job) throw new WorkspaceCsvError("not_found");
    if (expectedHash !== undefined && job.contentHash !== expectedHash) throw new WorkspaceCsvError("operation_conflict");
    return resultOf(tx, type, job);
  });
}

const errors = {
  invalid_csv: 400, invalid_operation: 400, operation_conflict: 409, not_found: 404, forbidden: 403, processing_closed: 409, temporarily_unavailable: 503,
} as const;
const headers = { "Cache-Control": "no-store" };
const fail = (code: string, status: number) => Response.json({ error: { code } }, { status, headers });

async function readBody(request: Request, maxBytes = 3 * CONTACT_CSV_LIMIT_BYTES, signal?: AbortSignal): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
  // JSON escaping can be larger than the CSV bytes, which are bounded after decoding.
  const body = await readBoundedRequestBytes(request.body, { maxBytes, timeoutMs: 5_000, signal });
  if (!body.ok) return null;
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)); } catch { return null; }
}

// A JSON control character can occupy six wire bytes. Reserve the remaining
// budget for the envelope and mapping. The decoded CSV keeps its original cap.
const meetingPreparationBodyLimit = 7 * CONTACT_CSV_LIMIT_BYTES;
const browserPreparationInput = contactCsvApplyInput.extend({ expectedScope: csvContentHash });

type MeetingPreparationAccess = { channel: "web"; browserOrigin: string; client: Tx } | { channel: "cli"; client: Tx };
type MeetingPreparationProof = {
  channel: "web" | "cli";
  credentialId: string;
  digest: string;
  workspaceId: string;
  userId: string;
  audience: string | null;
};

const refusedPreparation = (response: Response = businessActionNotFound()) => ({ ok: false as const, response });

/** Prepare a confirmed request inside a trusted service. The result is private
 * server state and must not be returned as a response or treated as standing at write time. */
export function prepareMeetingCsvForService(request: Request, access: MeetingPreparationAccess) {
  return prepareTrustedMeetingCsv(request, access, (contentHash, rows) => ({
    rowBinding: { version: 1 as const, rows: rows.map(row => bindMeetingCsvRow(contentHash, row)) },
  }));
}

function bindMeetingWriteRows(contentHash: string, rows: CsvRow[], starts: (Date | null)[]) {
  const writes = rows.map((row, index) => prepareMeetingCsvRowWrite(contentHash, row, starts[index]));
  return {
    rowBinding: { version: 2 as const, rows: writes.map(({ rowNumber, digest }) => ({ rowNumber, digest })) },
    rowWrites: writes.map(({ rowNumber, bytes }) => ({ rowNumber, bytes })),
  };
}

async function authorizeMeetingTerminal(request: Request, client: Tx) {
  const caller = await resolveBusinessActionCaller(request, MEETING_CSV_ROUTES.import, { client });
  if (caller.kind === "business_action" && caller.membership.role !== "ADMIN" && caller.membership.role !== "OWNER") {
    return { kind: "refused" as const, response: await refuseBusinessActionRole(caller, client) };
  }
  return caller;
}

/** Prepare write payloads for the independent writer on the v2 contract. */
export function prepareMeetingCsvForServiceV2(request: Request, access: MeetingPreparationAccess) {
  return prepareTrustedMeetingCsv(request, access, bindMeetingWriteRows);
}

/** Private authenticator entry for the dedicated process's least-privilege reader.
 * The audit sink is provisioned independently; absent or failed sinks never permit a refused call. */
export function prepareDedicatedMeetingCsvForServiceV2(
  request: Request, access: MeetingPreparationAccess, audit?: DedicatedMeetingRefusalAudit,
) {
  return prepareTrustedMeetingCsv(request, access, bindMeetingWriteRows,
    (candidate, client) => resolveDedicatedMeetingCaller(candidate, client, audit));
}

async function prepareTrustedMeetingCsv<T extends object>(
  request: Request, access: MeetingPreparationAccess,
  bindRows: (contentHash: string, rows: CsvRow[], starts: (Date | null)[]) => T,
  authorizeTerminal: typeof resolveDedicatedMeetingCaller = authorizeMeetingTerminal,
) {
  if (!access.client || request.method !== "POST" || request.signal.aborted) return refusedPreparation();
  try {
    if (access.channel === "web") {
      const origin = new URL(access.browserOrigin);
      if (origin.protocol !== "https:" || origin.origin !== access.browserOrigin || request.headers.has("authorization")
          || request.headers.get("origin") !== origin.origin || request.headers.get("sec-fetch-site") !== "same-origin") {
        return refusedPreparation();
      }
    }
    // Bound the transport read before reading live authority. Interpret the
    // submission only after authority is known, using the existing CSV limits.
    const raw = await readBody(request, meetingPreparationBodyLimit, request.signal);
    if (request.signal.aborted) return refusedPreparation();
    let proof: MeetingPreparationProof;
    if (access.channel === "web") {
      const prefix = SESSION_ID_COOKIE + "=";
      const cookies = (request.headers.get("cookie") ?? "").split(";").map(value => value.trim()).filter(value => value.startsWith(prefix));
      if (cookies.length !== 1 || cookies[0].length === prefix.length) return refusedPreparation();
      const session = await readBrowserSessionForService(cookies[0].slice(prefix.length), access.client);
      if (!session || !canManageWorkspaceImports(session.role) || !canManageWorkspaceRecords(session.role)
          || !canManageWorkspaceMemory(session.role)) return refusedPreparation();
      proof = { channel: "web", credentialId: session.sessionId, digest: session.sessionKeyHash,
        workspaceId: session.workspaceId, userId: session.userId, audience: null };
    } else {
      const caller = await authorizeTerminal(request, access.client);
      if (caller.kind === "refused") return refusedPreparation(caller.response);
      if (caller.kind !== "business_action") return refusedPreparation();
      const config = readBusinessActionConfig();
      const token = /^Bearer (hba_\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!config || !token) return refusedPreparation();
      const grant = await classifyBusinessActionAccessToken(token, { client: access.client });
      if (!grant.ok || grant.connectionId !== caller.connectionId || grant.membershipId !== caller.membership.id
          || grant.workspaceId !== caller.workspace.id || grant.userId !== caller.user.id || !grant.scopes.includes(caller.capability)) {
        return refusedPreparation();
      }
      proof = { channel: "cli", credentialId: grant.grantId, digest: grant.accessDigest,
        workspaceId: grant.workspaceId, userId: grant.userId, audience: config.audience };
    }

    if (request.signal.aborted) return refusedPreparation();
    const input = access.channel === "web" ? browserPreparationInput.safeParse(raw) : contactCsvApplyInput.safeParse(raw);
    if (!input.success) return refusedPreparation(fail("invalid_csv", 400));
    const { operationKey, expectedHash } = input.data;
    if (proof.channel === "web" && (!("expectedScope" in input.data)
        || input.data.expectedScope !== browserScope("meetings", proof.workspaceId, proof.userId)
        || !isWorkspaceCsvBrowserReference("meetings", operationKey, expectedHash))) {
      return refusedPreparation(fail("operation_conflict", 409));
    }
    const { contentHash, rows } = prepare("meetings", input.data);
    if (contentHash !== expectedHash) return refusedPreparation(fail("operation_conflict", 409));
    const { starts, meetingStartsAt, calendar } = meetingInputContext(rows);
    return { ok: true as const, proof, operationKey, contentHash, meetingStartsAt, ...bindRows(contentHash, rows, starts),
      calendar: JSON.parse(calendar) as NonNullable<ReturnType<typeof readMeetingCsvCommitmentCalendar>> };
  } catch (error) {
    if (error instanceof WorkspaceCsvError) return refusedPreparation(fail(error.code, errors[error.code]));
    return refusedPreparation(fail("temporarily_unavailable", 503));
  }
}

export async function workspaceCsvTerminal(request: Request, type: DurableCsvType, operation: Operation, caller: BusinessActionRouteCaller) {
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") return businessActionNotFound();
  const credential = /^Bearer (hba_\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!credential) return businessActionNotFound();
  const actor = { channel: "cli", workspaceId: caller.workspace.id, userId: caller.user.id, connectionId: caller.connectionId, credential } as const;
  try {
    if (operation === "result") {
      const query = new URL(request.url).searchParams;
      const key = contactCsvOperationKey.safeParse(query.get("operationKey"));
      if (query.size !== 1 || !key.success) return fail("invalid_operation", 400);
      const condition = csvContentHash.optional().safeParse(request.headers.get("x-import-expected-hash") ?? undefined);
      if (!condition.success) return fail("invalid_operation", 400);
      const receipt = type === "meetings"
        ? await readMeetingCsvImportResult(actor, key.data, condition.data)
        : await readWorkspaceCsvResult(actor, type, key.data, condition.data);
      // An older server can answer this GET while ignoring an unknown header.
      // The caller may trust this proof only after the digest was checked above.
      return auditedBusinessActionRead(caller, async () => receipt, undefined, undefined, (data) =>
        Response.json(data, { headers: condition.data === undefined ? headers : { ...headers, "X-Import-Hash-Verified": "1" } }));
    }
    const body = await readBody(request);
    if (operation === "preview") {
      const input = contactCsvInput.safeParse(body);
      if (!input.success) return fail("invalid_csv", 400);
      const receipt = type === "meetings" ? await previewMeetingCsvRows(actor, input.data) : await previewWorkspaceCsv(actor, type, input.data);
      return Response.json(receipt, { headers });
    }
    const input = contactCsvApplyInput.safeParse(body);
    if (!input.success) return fail("invalid_csv", 400);
    const meetingRequest = type === "meetings" && requiresDedicatedMeetingImport()
      ? new Request(request.url, { method: "POST", signal: request.signal, body: JSON.stringify(input.data),
        headers: { "Content-Type": "application/json", authorization: "Bearer " + credential } }) : undefined;
    const receipt = type === "meetings" ? await runMeetingCsvImport(actor, input.data, meetingRequest) : await importWorkspaceCsv(actor, type, input.data);
    return Response.json(receipt, { headers });
  } catch (error) {
    if (error instanceof WorkspaceCsvError) {
      if (error.code === "not_found") return businessActionNotFound();
      return fail(error.code, errors[error.code]);
    }
    return fail("temporarily_unavailable", 503);
  }
}
