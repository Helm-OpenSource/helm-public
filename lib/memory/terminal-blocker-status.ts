import "server-only";

import { createHash } from "node:crypto";
import { ActorType, BlockerStatus, CommitmentStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import {
  auditedBusinessActionRead, businessActionNotFound, businessActionUnavailable,
  readBusinessActionRoutes, refuseBusinessActionRole, resolveBusinessActionCaller, type BusinessActionRouteCaller,
} from "@/lib/ai-device/business-action-caller";
import {
  BusinessActionConfirmationError, cancelBusinessActionConfirmation, consumeBusinessActionConfirmation,
  prepareBusinessActionConfirmation, readBusinessActionConfirmation, type ConfirmationIntent,
} from "@/lib/ai-device/business-action-confirmation";
import { businessActionConfirmationPath, isBusinessActionConfirmationRef } from "@/lib/ai-device/business-action-confirmation-paths";
import { readBusinessActionConfig } from "@/lib/ai-device/business-action-contract";
import { memoryStatusDatabase } from "./status-write-database";
import { canManageWorkspaceMemory } from "./permissions";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { logEvent } from "@/lib/analytics";
import { writeAuditLog } from "@/lib/audit";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import { blockerStatusData, blockerStatusEvent, recordBlockerStatusDelta } from "./blocker.service";
import { commitmentStatusData, recordCommitmentStatusDelta } from "./commitment.service";
import { commitmentStatusSchema, resolveBlockerSchema, updateCommitmentStatusSchema } from "./schemas";

type Caller = Extract<BusinessActionRouteCaller, { kind: "business_action" }>;
type RecordKind = "blocker" | "commitment";
const receiptFields = { id: true, connectionId: true, payloadDigest: true, status: true,
  revision: true, createdAt: true, evolutionRefreshedAt: true } as const;
const blockerReceiptSelect = { ...receiptFields, blockerId: true, resolvedAt: true } satisfies Prisma.BlockerStatusWriteReceiptSelect;
const commitmentReceiptSelect = { ...receiptFields, commitmentId: true, fulfilledAt: true } satisfies Prisma.CommitmentStatusWriteReceiptSelect;
type Receipt = Prisma.BlockerStatusWriteReceiptGetPayload<{ select: typeof blockerReceiptSelect }>
  | Prisma.CommitmentStatusWriteReceiptGetPayload<{ select: typeof commitmentReceiptSelect }>;
const blockerSelect = { id: true, workspaceId: true, status: true, resolvedAt: true, updatedAt: true, resolutionNote: true,
  title: true, blockerType: true, severity: true, relatedOpportunityId: true } satisfies Prisma.BlockerSelect;
const commitmentSelect = { id: true, workspaceId: true, status: true, fulfilledAt: true, updatedAt: true, statusNote: true,
  title: true, overdueFlag: true, relatedOpportunityId: true } satisfies Prisma.CommitmentSelect;
type StatusBlocker = Prisma.BlockerGetPayload<{ select: typeof blockerSelect }>;
type StatusCommitment = Prisma.CommitmentGetPayload<{ select: typeof commitmentSelect }>;
type Context = { params: Promise<{ id: string }> };
const headers = { "Cache-Control": "no-store" };
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,191}$/u);
const operation = z.uuid().transform(value => value.toLowerCase());
const confirmationFields = { confirmationRef: z.string().refine(isBusinessActionConfirmationRef) };
const confirmationInput = z.strictObject(confirmationFields);
const common = { confirmationRef: confirmationFields.confirmationRef.optional(), operationKey: operation, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u) };
const blockerInput = { ...common, resolutionNote: resolveBlockerSchema.shape.resolutionNote };
const commitmentInput = z.strictObject({ ...common, status: commitmentStatusSchema, statusNote: updateCommitmentStatusSchema.shape.statusNote })
  .transform(value => ({ ...value, kind: "commitment" as const, note: value.statusNote }));
const changeStatus = z.strictObject({ ...blockerInput, status: z.enum(["OPEN", "MONITORING", "IGNORED"]) })
  .transform(value => ({ ...value, kind: "blocker" as const, note: value.resolutionNote }));
const resolve = z.strictObject(blockerInput)
  .transform(value => ({ ...value, kind: "blocker" as const, status: BlockerStatus.RESOLVED, note: value.resolutionNote }));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const version = (record: StatusBlocker | StatusCommitment) => "resolvedAt" in record
  ? [record.id, record.updatedAt, record.status, record.resolvedAt]
  : [record.id, record.updatedAt, record.status, record.fulfilledAt, record.overdueFlag];
const revision = (record: StatusBlocker | StatusCommitment) => digest(version(record));
const projection = (record: StatusBlocker | StatusCommitment) => "resolvedAt" in record
  ? { blockerId: record.id, resolvedAt: record.resolvedAt }
  : { commitmentId: record.id, fulfilledAt: record.fulfilledAt, overdue: record.overdueFlag };
const receiptRef = (receipt: Receipt) => "blockerId" in receipt ? receipt.blockerId : receipt.commitmentId;
const receiptProjection = (receipt: Receipt) => "blockerId" in receipt
  ? { blockerId: receipt.blockerId, resolvedAt: receipt.resolvedAt }
  : { commitmentId: receipt.commitmentId, fulfilledAt: receipt.fulfilledAt, overdue: receipt.status === CommitmentStatus.OVERDUE };
const error = (code: string, status: number) => Response.json({ error: { code } }, { status, headers });
const response = (data: unknown) => Response.json({ success: true, data }, { headers });
const target = (caller: Caller, id: string) => ({ id, workspaceId: caller.workspace.id });
const sourcePage = "/memory";
const receiptKey = (caller: Caller, operationKey: string) => ({
  workspaceId: caller.workspace.id, actorUserId: caller.user.id, operationDigest: digest(operationKey),
});
const outcome = (receipt: Receipt, operationKey: string) => ({
  operationKey, ...receiptProjection(receipt), state: "committed", status: receipt.status,
  revision: receipt.revision, createdAt: receipt.createdAt,
  evolution: receipt.evolutionRefreshedAt ? "complete" : "pending_verification",
});

async function terminalCaller(request: Request, route: string, client: Prisma.TransactionClient) {
  const caller = await resolveBusinessActionCaller(request, route, { client });
  if (caller.kind === "browser") return businessActionNotFound();
  if (caller.kind === "refused") return caller.response;
  if (!canManageWorkspaceMemory(caller.membership.role)) {
    return refuseBusinessActionRole(caller, client);
  }
  return caller;
}

function databaseForRoute(route: string) {
  if (!readBusinessActionConfig()) return businessActionNotFound();
  const routes = readBusinessActionRoutes();
  if (!routes) return businessActionUnavailable();
  if (!routes.includes(route)) return businessActionNotFound();
  return memoryStatusDatabase() ?? businessActionUnavailable();
}

function transaction<T>(database: NonNullable<ReturnType<typeof memoryStatusDatabase>>, work: (client: Prisma.TransactionClient) => Promise<T>) {
  return runWithWriteConflictRetry(() => database.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: cause => isWriteConflictError(cause)
      || (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === "P2002"),
  });
}

const readRoute = { blocker: "blockers/[id]/terminal-status:GET", commitment: "commitments/[id]/terminal-status:GET" } as const;
const writeRoute = {
  status: "blockers/[id]/terminal-status:POST", resolve: "blockers/[id]/terminal-resolve:POST",
  commitment: "commitments/[id]/terminal-status:POST",
} as const;

function findRecord(client: Prisma.TransactionClient, kind: RecordKind, where: { workspaceId: string; id: string }) {
  return kind === "blocker" ? client.blocker.findUnique({ where, select: blockerSelect })
    : client.commitment.findUnique({ where, select: commitmentSelect });
}

function findReceipt(client: Prisma.TransactionClient, kind: RecordKind, key: ReturnType<typeof receiptKey>) {
  const where = { workspaceId_actorUserId_operationDigest: key };
  return kind === "blocker" ? client.blockerStatusWriteReceipt.findUnique({ where, select: blockerReceiptSelect })
    : client.commitmentStatusWriteReceipt.findUnique({ where, select: commitmentReceiptSelect });
}

export const blockerStatusRead = statusRead("blocker");
export const commitmentStatusRead = statusRead("commitment");

function statusRead(kind: RecordKind) {
  return async (request: Request, context: Context) => {
    if (!request.headers.has("authorization")) return businessActionNotFound();
    const route = readRoute[kind];
    const database = databaseForRoute(route);
    if (database instanceof Response) return database;
    try {
      return await transaction(database, async client => {
        const caller = await terminalCaller(request, route, client);
        if (caller instanceof Response) return caller;
        const id = recordId.safeParse((await context.params).id);
        const params = new URL(request.url).searchParams;
        const key = params.has("operationKey") ? operation.safeParse(params.get("operationKey")) : null;
        if (!id.success || params.size !== (key ? 1 : 0) || key?.success === false) return error("invalid_input", 400);
        return auditedBusinessActionRead(caller, async () => {
          const existing = await findRecord(client, kind, target(caller, id.data));
          if (!existing) return null;
          if (!key) return { ...projection(existing), status: existing.status, revision: revision(existing) };
          const receipt = await findReceipt(client, kind, receiptKey(caller, key.data));
          return receipt && receiptRef(receipt) === existing.id && receipt.connectionId === caller.connectionId
            ? outcome(receipt, key.data) : null;
        }, businessActionNotFound, client);
      });
    } catch {
      return businessActionUnavailable();
    }
  };
}

export const blockerStatusWrite = (action: "status" | "resolve") => statusWrite(action);
export const commitmentStatusWrite = statusWrite("commitment");

function statusWrite(action: keyof typeof writeRoute) {
  const route = writeRoute[action];
  const kind: RecordKind = action === "commitment" ? "commitment" : "blocker";
  return async (request: Request, context: Context) => {
    if (!request.headers.has("authorization")) return businessActionNotFound();
    const database = databaseForRoute(route);
    if (database instanceof Response) return database;
    const params = new URL(request.url).searchParams;
    const phase = params.get("phase");
    try {
      const preflight = await transaction(database, client => terminalCaller(request, route, client));
      if (preflight instanceof Response) return preflight;
      const id = recordId.safeParse((await context.params).id);
      if (!id.success || (params.size !== 0 && (params.size !== 1
        || (phase !== "prepare" && phase !== "status" && phase !== "cancel")))) return error("invalid_input", 400);
      const body = await readBoundedRequestBytes(request.body, { maxBytes: 4096, timeoutMs: 5000 });
      if (!body.ok) return error("invalid_input", 400);
      let input: unknown;
      try {
        input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
      } catch {
        return error("invalid_input", 400);
      } finally {
        body.bytes.fill(0);
      }
      if (phase === "status" || phase === "cancel") {
        const parsedConfirmation = confirmationInput.safeParse(input);
        if (!parsedConfirmation.success) return error("invalid_input", 400);
        const { confirmationRef } = parsedConfirmation.data;
        return await transaction(database, async client => {
          const caller = await terminalCaller(request, route, client);
          if (caller instanceof Response) return caller;
          const actor = confirmationActor(caller, route, id.data);
          const ticket = phase === "status"
            ? await readBusinessActionConfirmation(actor, confirmationRef, undefined, client)
            : await cancelBusinessActionConfirmation(client, actor, confirmationRef);
          return confirmationResponse(ticket);
        });
      }
      const parsed = (action === "resolve" ? resolve : action === "status" ? changeStatus : commitmentInput).safeParse(input);
      if (!parsed.success || (phase === "prepare" && parsed.data.confirmationRef)) return error("invalid_input", 400);
      const result = await transaction(database, async client => {
        const caller = await terminalCaller(request, route, client);
        if (caller instanceof Response) return caller;
        const command = parsed.data;
        const { operationKey, expectedRevision, note, status, confirmationRef } = command;
        const key = receiptKey(caller, operationKey);
        const payloadDigest = digest([action, id.data, status, expectedRevision, note ?? null]);
        const { workspaceId } = key;
        const table = kind === "blocker" ? Prisma.sql`Blocker` : Prisma.sql`Commitment`;
        const locked = await client.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM ${table} WHERE workspaceId = ${workspaceId} AND id = ${id.data} FOR UPDATE
        `;
        if (!locked.length) return businessActionNotFound();
        const prior = await findReceipt(client, kind, key);
        if (prior && phase !== "prepare") {
          if (prior.connectionId !== caller.connectionId) return businessActionNotFound();
          if (receiptRef(prior) !== id.data || prior.payloadDigest !== payloadDigest) return error("idempotency_conflict", 409);
          return { receipt: prior, operationKey };
        }
        if (prior && (prior.connectionId !== caller.connectionId || receiptRef(prior) !== id.data || prior.payloadDigest !== payloadDigest)) {
          return prior.connectionId !== caller.connectionId ? businessActionNotFound() : error("idempotency_conflict", 409);
        }
        const existing = await findRecord(client, kind, target(caller, id.data));
        if (!existing) return businessActionNotFound();
        if (!prior && revision(existing) !== expectedRevision) return error("stale_revision", 409);
        const currentCaller = await terminalCaller(request, route, client);
        if (currentCaller instanceof Response) return currentCaller;
        const confirmationCaller = confirmationActor(currentCaller, route, id.data);
        const intent: ConfirmationIntent = {
          operationKey,
          body: { action, targetId: id.data, status, expectedRevision, note: note ?? null },
          approval: { kind: "presence" },
          reauth: false,
        };
        if (phase === "prepare") {
          const summary = `${kind === "blocker" ? "组织阻碍" : "承诺"} ${id.data} → ${status}`;
          return confirmationResponse(await prepareBusinessActionConfirmation(client, confirmationCaller, intent, summary, undefined, {
            lock: "pending_tickets",
          }));
        }
        if (!confirmationRef) return error("confirmation_required", 409);
        const confirmation = await consumeBusinessActionConfirmation(client, confirmationCaller, confirmationRef, intent);
        const now = await aiDeviceNow(client);
        const actor = { workspaceId, actorUserId: caller.user.id, actorType: ActorType.USER, sourcePage };
        const receiptData = { ...key, connectionId: caller.connectionId, payloadDigest, createdAt: now };
        const effect = "resolvedAt" in existing && command.kind === "blocker"
          ? await updateBlocker(client, existing, command.status, note, now, actor, receiptData)
          : "fulfilledAt" in existing && command.kind === "commitment"
            ? await updateCommitment(client, existing, command.status, note, now, actor, receiptData)
            : null;
        if (!effect) throw new Error("Unexpected status or record kind");
        const { receipt, deltaEventId, targetType, transition, actionType } = effect;
        const metadata = { previousStatus: existing.status, nextStatus: receipt.status };
        await writeAuditLog({ workspaceId, userId: actor.actorUserId, actor: "Operator terminal", actorType: ActorType.USER,
          actionType, targetType,
          targetId: id.data, summary: `${targetType} status updated`, sourcePage,
          payload: { ...metadata, ...confirmation, receiptId: receipt.id, deltaEventId, capability: caller.capability, connectionId: caller.connectionId },
        }, { client });
        await logEvent({ workspaceId, userId: actor.actorUserId, eventName: transition, eventCategory: "memory",
          targetType, targetId: id.data, sourcePage, createdAt: now, metadata }, { client });
        return { receipt, operationKey };
      });
      if (result instanceof Response) return result;
      return response(outcome(result.receipt, result.operationKey));
    } catch (cause) {
      if (cause instanceof BusinessActionConfirmationError) {
        if (cause.code === "not_found") return businessActionNotFound();
        if (phase === null && cause.code === "confirmation_expired") return error(cause.code, 410);
        return error(cause.code, cause.code === "pending_limit" ? 429 : 409);
      }
      return businessActionUnavailable();
    }
  };
}

function confirmationActor(caller: Caller, route: string, id: string) {
  // The terminal authorizes the registered route first. Scope the stored ticket
  // to the concrete target even when the request carries only its ticket ref.
  return { userId: caller.user.id, workspaceId: caller.workspace.id, connectionId: caller.connectionId,
    capability: caller.capability, route: route + "#" + digest(id) };
}

function confirmationResponse(ticket: { confirmationRef: string; state: string; expiresAt: string }) {
  return response({ ...ticket, confirmationPath: businessActionConfirmationPath(ticket.confirmationRef) });
}

type MutationActor = { workspaceId: string; actorUserId: string; actorType: ActorType; sourcePage: string };
type ReceiptInput = ReturnType<typeof receiptKey> & { connectionId: string; payloadDigest: string; createdAt: Date };

async function updateBlocker(client: Prisma.TransactionClient, existing: StatusBlocker, status: BlockerStatus, note: string | undefined,
  now: Date, actor: MutationActor, common: ReceiptInput) {
  const record = await client.blocker.update({ where: { id: existing.id, workspaceId: existing.workspaceId }, select: blockerSelect,
    data: blockerStatusData(existing, status, note, now) });
  const delta = await recordBlockerStatusDelta(record, actor, client);
  const receipt = await client.blockerStatusWriteReceipt.create({ data: { ...common,
    blockerId: record.id, status, revision: revision(record), resolvedAt: record.resolvedAt,
  }, select: blockerReceiptSelect });
  return { receipt, deltaEventId: delta.id, targetType: "Blocker", transition: blockerStatusEvent(existing.status, status),
    actionType: status === BlockerStatus.RESOLVED ? "BLOCKER_RESOLVED" : "BLOCKER_STATUS_UPDATED" };
}

async function updateCommitment(client: Prisma.TransactionClient, existing: StatusCommitment, status: CommitmentStatus, note: string | undefined,
  now: Date, actor: MutationActor, common: ReceiptInput) {
  const record = await client.commitment.update({ where: { id: existing.id, workspaceId: existing.workspaceId }, select: commitmentSelect,
    data: commitmentStatusData(existing, status, note, now) });
  const delta = await recordCommitmentStatusDelta(existing, record, actor, client);
  const receipt = await client.commitmentStatusWriteReceipt.create({ data: { ...common,
    commitmentId: record.id, status, revision: revision(record), fulfilledAt: record.fulfilledAt,
  }, select: commitmentReceiptSelect });
  return { receipt, deltaEventId: delta.id, targetType: "Commitment",
    transition: status === CommitmentStatus.FULFILLED ? "commitment_fulfilled" : "commitment_status_updated",
    actionType: "COMMITMENT_STATUS_UPDATED" };
}
