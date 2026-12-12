import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import { ActorType, ImportJobStatus, ImportMatchStatus, ImportSourceType, Prisma, UsageType } from "@prisma/client";
import {
  businessActionNotFound, CONTACT_CSV_CAPABILITIES, type BusinessActionRouteCaller,
} from "@/lib/ai-device/business-action-caller";
import { classifyBusinessActionAccessToken } from "@/lib/ai-device/business-action-device";
import { writeAuditLog } from "@/lib/audit";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { canManageWorkspaceImports } from "@/lib/auth/import-governance";
import { blocksNewProcessing, ensureWorkspaceCommercialFoundation, resolveAccessStateFromDates } from "@/lib/billing/foundation";
import { recordIdempotentUsageInTransaction } from "@/lib/billing/usage-ledger";
import { db } from "@/lib/db";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import { buildSuggestedMapping, createCsvCompany, getImportConfig, mapRows, parseCsv } from "@/lib/imports";
const CONTACT_CSV_LIMIT_BYTES = 128 * 1024;
const contactCsvOperationKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const contactCsvInput = z.object({
  csvText: z.string().min(1).max(CONTACT_CSV_LIMIT_BYTES),
  mapping: z.record(z.string(), z.string()).optional(),
}).strict();
const contactCsvApplyInput = contactCsvInput.extend({
  operationKey: contactCsvOperationKey,
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
});

const CONTACT_CSV_LIMIT_ROWS = 100;
const entityType = "contact";
const fields = getImportConfig("contacts").fields.map(field => field.key);
const fieldLimit = 191;
const committedMatches = [ImportMatchStatus.CREATED, ImportMatchStatus.UPDATED] as const;
const rowErrors = [
  "missing_name", "value_too_long", "owner_unavailable", "company_ambiguous", "contact_unavailable", "row_failed",
] as const;

type BatchError = "invalid_csv" | "invalid_operation" | "operation_conflict" | "not_found" | "forbidden" | "processing_closed";
type RowError = (typeof rowErrors)[number];
type Operation = keyof typeof CONTACT_CSV_CAPABILITIES;
type Tx = Prisma.TransactionClient;
export type ContactCsvActor = { workspaceId: string; userId: string } & (
  { channel: "browser"; sessionId: string } | { channel: "cli"; connectionId: string; credential: string }
);
type Actor = ContactCsvActor;
type Csv = { csvText: string; mapping?: Record<string, string> };
type CsvRow = { rowNumber: number; mapped: Record<string, string> };
export type ContactCsvResult = Awaited<ReturnType<typeof resultOf>>;

export class ContactCsvError extends Error {
  constructor(readonly code: BatchError) { super(code); }
}
class InvalidContactRow extends Error {
  constructor(readonly code: RowError) { super(code); }
}

function transaction<T>(work: (tx: Tx) => Promise<T>) {
  return runWithWriteConflictRetry(() => db.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: error => isWriteConflictError(error)
      || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"),
  });
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function prepare(input: Csv) {
  if (Buffer.byteLength(input.csvText) > CONTACT_CSV_LIMIT_BYTES) throw new ContactCsvError("invalid_csv");
  let parsed: ReturnType<typeof parseCsv>;
  try { parsed = parseCsv(input.csvText, { requireClosedQuotes: true }); }
  catch { throw new ContactCsvError("invalid_csv"); }
  const { headers, rows } = parsed;
  const chosen = input.mapping ?? buildSuggestedMapping("contacts", headers);
  if (!rows.length || rows.length > CONTACT_CSV_LIMIT_ROWS || headers.some(header => !header || header === "__ignore__")
      || new Set(headers.map(header => header.toLowerCase())).size !== headers.length
      || rows.some(row => row.length > headers.length)
      || Object.entries(chosen).some(([field, column]) => !fields.includes(field) ||
        (column !== "__ignore__" && !headers.includes(column)))) {
    throw new ContactCsvError("invalid_csv");
  }
  const mapping = Object.fromEntries(fields.map(field => [field, chosen[field] ?? "__ignore__"]));
  return { contentHash: hash([input.csvText, mapping]), headers, mapping, rows: mapRows(headers, rows, mapping) };
}

function validateRow(mapped: CsvRow["mapped"]): RowError | null {
  if (!mapped.name) return "missing_name";
  return Object.values(mapped).some(value => value.length > fieldLimit) ? "value_too_long" : null;
}

async function authorize(tx: Tx, actor: Actor, operation: Operation) {
  const now = new Date();
  if (actor.channel === "cli") {
    const credential = await classifyBusinessActionAccessToken(actor.credential, { client: tx });
    if (!credential.ok || credential.workspaceId !== actor.workspaceId || credential.userId !== actor.userId
        || credential.connectionId !== actor.connectionId || !credential.scopes.includes(CONTACT_CSV_CAPABILITIES[operation])) {
      throw new ContactCsvError("forbidden");
    }
  } else {
    const session = await tx.authSession.findUnique({
      where: { id: actor.sessionId }, select: { activeWorkspaceId: true, userId: true, expiresAt: true, revokedAt: true },
    });
    if (!session || session.revokedAt || session.expiresAt <= now || session.userId !== actor.userId
        || session.activeWorkspaceId !== actor.workspaceId) throw new ContactCsvError("forbidden");
  }

  const membership = await tx.membership.findUnique({
    where: { workspaceId_userId: { workspaceId: actor.workspaceId, userId: actor.userId } },
    select: { role: true, status: true, accessScope: true, workspace: { select: { status: true } },
      user: { select: { name: true } } },
  });
  if (!membership || membership.status !== "ACTIVE" || membership.workspace.status !== "ACTIVE" || externalScopeOf(membership) !== null
      || !canManageWorkspaceImports(membership.role) || (actor.channel === "cli" && !["OWNER", "ADMIN"].includes(membership.role))) {
    throw new ContactCsvError("forbidden");
  }
  return membership.user.name;
}

export async function previewContactCsv(actor: Actor, input: Csv) {
  await authorize(db, actor, "preview");
  const { contentHash, rows } = prepare(input);
  return { contentHash, totalRows: rows.length,
    rows: rows.map(({ rowNumber, mapped }) => ({ rowNumber, issue: validateRow(mapped) })) };
}

export async function contactCsvBrowserBinding(sessionId: string | null) {
  if (!sessionId) throw new ContactCsvError("forbidden");
  const session = await db.authSession.findUnique({
    where: { id: sessionId }, select: { activeWorkspaceId: true, userId: true },
  });
  if (!session?.activeWorkspaceId) throw new ContactCsvError("forbidden");
  const actor = { channel: "browser", workspaceId: session.activeWorkspaceId, userId: session.userId, sessionId } as const;
  await authorize(db, actor, "preview");
  return { actor, scope: hash(["browser-contact-csv", actor.workspaceId, actor.userId]) };
}

export async function previewContactCsvForBrowser(sessionId: string | null, input: Csv, english: boolean) {
  const { scope } = await contactCsvBrowserBinding(sessionId);
  const { contentHash, headers, mapping, rows } = prepare(input);
  const validation = rows.flatMap(({ rowNumber, mapped }) => {
    const issue = validateRow(mapped);
    if (!issue) return [];
    if (issue === "missing_name") return [english ? `Row ${rowNumber} needs a contact name` : `第 ${rowNumber} 行缺少联系人姓名`];
    return [english ? `A contact field on row ${rowNumber} is too long` : `第 ${rowNumber} 行联系人字段过长`];
  });
  const insights = rows.some(({ mapped }) => mapped.companyName) ? [
    english ? "Company names are matched to companies in this workspace, or create a company if no match exists."
      : "公司名会关联本工作区的已有公司，无匹配时新建。",
  ] : [];
  return { headers, mapping, sampleRows: rows.slice(0, 5), totalRows: rows.length, validation, insights, contentHash, recoveryScope: scope };
}

const workspaceOwner = (actor: Actor, operationKey: string) => ({
  workspaceId: actor.workspaceId, createdByUserId: actor.userId, operationKey,
});
const sourceIdOf = (actor: Actor) => `contact-csv:${hash([actor.workspaceId, actor.userId])}`;

function assertOperation(operationKey: string) {
  if (!contactCsvOperationKey.safeParse(operationKey).success) throw new ContactCsvError("invalid_operation");
}

async function findJob(tx: Tx, actor: Actor, operationKey: string) {
  return tx.importJob.findFirst({
    where: {
      ...workspaceOwner(actor, operationKey), sourceId: sourceIdOf(actor),
      source: { workspaceId: actor.workspaceId, userId: actor.userId, sourceType: ImportSourceType.CSV, status: "CONNECTED" },
    },
  });
}

async function begin(actor: Actor, operationKey: string, contentHash: string, totalRecords: number) {
  return transaction(async tx => {
    await authorize(tx, actor, "import");
    const previous = await findJob(tx, actor, operationKey);
    if (previous) {
      if (previous.contentHash !== contentHash) throw new ContactCsvError("operation_conflict");
      return previous;
    }
    const state = await ensureWorkspaceCommercialFoundation(actor.workspaceId, new Date(), tx);
    if (!state || blocksNewProcessing(state)) throw new ContactCsvError("processing_closed");
    const sourceId = sourceIdOf(actor);
    const source = await tx.importSource.upsert({
      where: { id: sourceId }, update: {},
      create: {
        id: sourceId, workspaceId: actor.workspaceId, userId: actor.userId, sourceType: ImportSourceType.CSV,
        sourceName: "Contact CSV", status: "CONNECTED",
      },
    });
    if (source.workspaceId !== actor.workspaceId || source.userId !== actor.userId || source.sourceType !== ImportSourceType.CSV
        || source.status !== "CONNECTED") {
      throw new ContactCsvError("forbidden");
    }
    return tx.importJob.create({
      data: {
        ...workspaceOwner(actor, operationKey), sourceId, contentHash, jobType: "INITIAL_IMPORT",
        status: ImportJobStatus.RUNNING, totalRecords,
      },
    });
  });
}

async function assertProcessing(tx: Tx, workspaceId: string) {
  const [trial, billing] = await Promise.all([
    tx.trialState.findUnique({ where: { workspaceId } }),
    tx.billingAccount.findUnique({ where: { workspaceId }, select: { billingPeriodEndsAt: true } }),
  ]);
  if (!trial || blocksNewProcessing(resolveAccessStateFromDates({ ...trial, billingPeriodEndsAt: billing?.billingPeriodEndsAt }))) {
    throw new ContactCsvError("processing_closed");
  }
}

const itemKey = (jobId: string, rowNumber: number) => ({
  importJobId: jobId, externalType: entityType, externalId: String(rowNumber),
});
const wasCommitted = (state?: ImportMatchStatus) => committedMatches.some(value => value === state);

async function writeRow(tx: Tx, actor: Actor, jobId: string, { rowNumber, mapped }: CsvRow) {
  const key = itemKey(jobId, rowNumber);
  const previous = await tx.importItem.findUnique({ where: { importJobId_externalType_externalId: key } });
  if (wasCommitted(previous?.matchStatus)) return;
  await assertProcessing(tx, actor.workspaceId);
  const error = validateRow(mapped);
  if (error) throw new InvalidContactRow(error);

  const { workspaceId } = actor;
  let ownerId: string | null = null;
  if (mapped.owner) {
    const candidates = await tx.membership.findMany({
      where: { workspaceId, status: "ACTIVE", user: { OR: [{ email: mapped.owner }, { name: mapped.owner }] } },
      select: { userId: true, accessScope: true }, take: 2,
    });
    if (candidates.length !== 1 || externalScopeOf(candidates[0]) !== null) throw new InvalidContactRow("owner_unavailable");
    ownerId = candidates[0].userId;
  }

  const contacts = mapped.email ? await tx.contact.findMany({
    where: { workspaceId, email: mapped.email }, select: { id: true, archivedAt: true, mergedIntoId: true }, take: 2,
  }) : [];
  const existing = contacts[0];
  if (contacts.length > 1 || existing?.archivedAt || existing?.mergedIntoId) throw new InvalidContactRow("contact_unavailable");

  const companies = mapped.companyName ? await tx.company.findMany({
    where: { workspaceId, name: mapped.companyName }, select: { id: true, name: true }, take: 2,
  }) : [];
  if (companies.length > 1) throw new InvalidContactRow("company_ambiguous");
  const company = companies[0] ?? (mapped.companyName ? await createCsvCompany(tx, workspaceId, mapped.companyName) : null);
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
  const outcome = {
    mappedObjectType: entityType, mappedObjectId: contact.id, matchStatus: existing ? ImportMatchStatus.UPDATED : ImportMatchStatus.CREATED,
    errorMessage: null, warningMessage: company ? companies.length ? "company_linked" : "company_created" : null,
  };
  await tx.importItem.upsert({
    where: { importJobId_externalType_externalId: key },
    create: { ...outcome, ...key, workspaceId }, update: outcome,
  });
}

async function recordFailure(tx: Tx, actor: Actor, jobId: string, rowNumber: number, code: RowError) {
  const key = itemKey(jobId, rowNumber);
  const previous = await tx.importItem.findUnique({ where: { importJobId_externalType_externalId: key } });
  if (wasCommitted(previous?.matchStatus)) return;
  const data = { matchStatus: ImportMatchStatus.SKIPPED, errorMessage: code };
  await tx.importItem.upsert({
    where: { importJobId_externalType_externalId: key },
    create: { ...data, ...key, workspaceId: actor.workspaceId }, update: data,
  });
}

async function resultOf(tx: Tx, job: { id: string; workspaceId: string; totalRecords: number; finishedAt: Date | null }) {
  const items = await tx.importItem.findMany({
    where: { importJobId: job.id, workspaceId: job.workspaceId, externalType: entityType },
    select: { externalId: true, matchStatus: true, errorMessage: true, warningMessage: true },
  });
  const recorded = new Map(items.map(item => [Number(item.externalId), item]));
  const rows = Array.from({ length: job.totalRecords }, (_, index) => {
    const rowNumber = index + 2;
    const item = recorded.get(rowNumber);
    if (!item) return { rowNumber, status: "pending" } as const;
    if (wasCommitted(item.matchStatus)) {
      const company = item.warningMessage === "company_created" ? "created" : item.warningMessage === "company_linked" ? "linked" : null;
      return { rowNumber, status: item.matchStatus === ImportMatchStatus.CREATED ? "created" : "updated", company } as const;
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

async function finish(actor: Actor, operationKey: string) {
  return transaction(async tx => {
    const actorName = await authorize(tx, actor, "import");
    const job = await findJob(tx, actor, operationKey);
    if (!job) throw new ContactCsvError("not_found");
    const ended = new Date();
    const result = await resultOf(tx, { ...job, finishedAt: ended });
    if (result.state === "in_progress") return result;
    const counters = { successRecords: result.created + result.updated, failedRecords: result.failed };
    if (!job.finishedAt) {
      await recordIdempotentUsageInTransaction(tx, {
        workspaceId: actor.workspaceId, userId: actor.userId, usageType: UsageType.CRM_IMPORT,
        operationKey: `contact-csv:${job.id}`, sourcePage: "/imports", metadata: { importType: "contacts", channel: "csv" },
      });
      await writeAuditLog({
        workspaceId: actor.workspaceId, userId: actor.userId, actor: actorName, actorType: ActorType.USER,
        actionType: "CSV_IMPORT_COMPLETED", targetType: "ContactCsvImportJob", targetId: job.id,
        summary: "Contact CSV import processed", payload: { importType: "contacts" },
      }, { client: tx });
      await tx.eventLog.create({
        data: {
          workspaceId: actor.workspaceId, userId: actor.userId, eventName: "csv_import_completed", eventCategory: "import",
          targetType: "ContactCsvImportJob", targetId: job.id, sourcePage: "/imports",
          metadata: JSON.stringify({ type: "contacts" }),
        },
      });
    }
    await tx.importJob.update({
      where: { id: job.id },
      data: { ...counters, finishedAt: job.finishedAt ?? ended, status: result.failed ? "COMPLETED_WITH_WARNINGS" : "COMPLETED" },
    });
    return result;
  });
}

export async function importContactCsv(actor: Actor, input: Csv & { operationKey: string; expectedHash?: string }) {
  assertOperation(input.operationKey);
  await authorize(db, actor, "import");
  const { contentHash, rows } = prepare(input);
  if (input.expectedHash !== undefined && input.expectedHash !== contentHash) throw new ContactCsvError("operation_conflict");
  const job = await begin(actor, input.operationKey, contentHash, rows.length);
  if (job.status === ImportJobStatus.COMPLETED) {
    return transaction(async tx => {
      await authorize(tx, actor, "import");
      const recorded = await findJob(tx, actor, input.operationKey);
      if (!recorded) throw new ContactCsvError("not_found");
      return resultOf(tx, recorded);
    });
  }
  for (const row of rows) {
    try {
      await transaction(async tx => {
        await authorize(tx, actor, "import");
        if (!(await findJob(tx, actor, input.operationKey))) throw new ContactCsvError("not_found");
        await writeRow(tx, actor, job.id, row);
      });
    } catch (error) {
      if (error instanceof ContactCsvError) throw error;
      const code = error instanceof InvalidContactRow ? error.code : "row_failed";
      await transaction(async tx => {
        await authorize(tx, actor, "import");
        if (!(await findJob(tx, actor, input.operationKey))) throw new ContactCsvError("not_found");
        await recordFailure(tx, actor, job.id, row.rowNumber, code);
      });
    }
  }
  return finish(actor, input.operationKey);
}

export async function readContactCsvResult(actor: Actor, operationKey: string) {
  assertOperation(operationKey);
  return transaction(async tx => {
    await authorize(tx, actor, "result");
    const job = await findJob(tx, actor, operationKey);
    if (!job) throw new ContactCsvError("not_found");
    return resultOf(tx, job);
  });
}

const errors = {
  invalid_csv: 400, invalid_operation: 400, operation_conflict: 409, not_found: 404, forbidden: 403, processing_closed: 409,
} as const;
const headers = { "Cache-Control": "no-store" };
const fail = (code: string, status: number) => Response.json({ error: { code } }, { status, headers });

async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return null;
  // JSON escaping can be larger than the CSV bytes, which are bounded after decoding.
  const body = await readBoundedRequestBytes(request.body, { maxBytes: 3 * CONTACT_CSV_LIMIT_BYTES, timeoutMs: 5_000 });
  if (!body.ok) return null;
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)); } catch { return null; }
}

export async function contactCsvTerminal(request: Request, operation: Operation, caller: BusinessActionRouteCaller) {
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
      return Response.json(await readContactCsvResult(actor, key.data), { headers });
    }
    const body = await readBody(request);
    if (operation === "preview") {
      const input = contactCsvInput.safeParse(body);
      if (!input.success) return fail("invalid_csv", 400);
      return Response.json(await previewContactCsv(actor, input.data), { headers });
    }
    const input = contactCsvApplyInput.safeParse(body);
    if (!input.success) return fail("invalid_csv", 400);
    return Response.json(await importContactCsv(actor, input.data), { headers });
  } catch (error) {
    if (error instanceof ContactCsvError) {
      if (error.code === "not_found") return businessActionNotFound();
      return fail(error.code, errors[error.code]);
    }
    return fail("temporarily_unavailable", 503);
  }
}
