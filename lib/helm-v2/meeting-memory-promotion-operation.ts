import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { ActorType, MembershipStatus, Prisma, type RuntimeMemoryPromotionOperation, type RuntimeMemoryPromotionStatus } from "@prisma/client";
import { z } from "zod";
import { auditedBusinessActionRead, type BusinessActionRouteCaller, refuseBusinessActionRole } from "@/lib/ai-device/business-action-caller";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { writeAuditLog } from "@/lib/audit";
import { canReviewWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { buildMetricDate } from "./runtime-upgrade-handoff";
import { readRuntimeCoordinationMetrics, recordExplicitRuntimeMemoryPromotion } from "./runtime-upgrade";

export const runtimePromotionOperationKey = z.uuid().transform(key => key.toLowerCase());
const runtimePromotionReference = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const runtimePromotionInput = z.strictObject({ meetingId: runtimePromotionReference, operationKey: runtimePromotionOperationKey.optional() });
export const runtimePromotionResultInput = z.strictObject({ meetingId: runtimePromotionReference,
  operationKey: runtimePromotionOperationKey, cursor: runtimePromotionReference.nullable() });
const nonnegative = z.number().int().nonnegative();
const snapshotSchema = z.strictObject({ activeSessions: nonnegative, actionReadyCount: nonnegative, reviewNeededCount: nonnegative,
  waitingOnSignalCount: nonnegative, waitingOnAuthorityCount: nonnegative, capabilityGapCount: nonnegative, openProblemSpaces: nonnegative });
const pageSize = 20;
const headers = { "Cache-Control": "no-store" };
const missing = (code: string, status = 404) => Response.json({ error: { code } }, { status, headers });

function reportFailure(phase: "operation" | "item" | "metrics" | "result", error: unknown) {
  const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : "internal";
  console.warn("[meeting-memory-promotion]", JSON.stringify({ phase, code }));
}

const unavailable = () => missing("temporarily_unavailable", 503);

type Actor = { workspaceId: string; userId: string; channel: "browser" | "terminal" };
type Context = { actor: Actor; caller?: Extract<BusinessActionRouteCaller, { kind: "business_action" }> };
type Authorize = (tx: Prisma.TransactionClient) => Promise<Context | Response>;
type TerminalCaller = (tx: Prisma.TransactionClient) => Promise<BusinessActionRouteCaller>;
type Target = { meetingId: string; operationKey: string };
type BrowserSession = NonNullable<Awaited<ReturnType<typeof getCurrentWorkspaceSessionOrNull>>>;

function transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return runWithWriteConflictRetry(() => db.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: error => isWriteConflictError(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"),
  });
}

function keyFor(actor: Actor, operationKey: string) {
  return { workspaceId: actor.workspaceId, actorUserId: actor.userId, operationDigest: createHash("sha256").update(operationKey).digest("hex") };
}

const authorizedMeeting = (tx: Prisma.TransactionClient, workspaceId: string, id: string) =>
  tx.meeting.findUnique({ where: { workspaceId, id }, select: { id: true } });

async function begin(tx: Prisma.TransactionClient, actor: Actor, target: Target) {
  const meeting = await authorizedMeeting(tx, actor.workspaceId, target.meetingId);
  if (!meeting) return missing("meeting_not_found");
  const key = keyFor(actor, target.operationKey);
  const prior = await tx.runtimeMemoryPromotionOperation.findUnique({ where: { workspaceId_actorUserId_operationDigest: key } });
  if (prior) return prior.meetingId === meeting.id ? prior : missing("idempotency_conflict", 409);
  const session = await tx.runtimeSession.findFirst({ where: { workspaceId: actor.workspaceId, meetingId: meeting.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
  if (!session) return missing("runtime_session_not_found");
  const capturedAt = await aiDeviceNow(tx);
  const aggregate = await readRuntimeCoordinationMetrics(actor.workspaceId, tx);
  const candidates = await tx.memoryCandidate.findMany({ where: { workspaceId: actor.workspaceId, runtimeSessionId: session.id, memberGatewaySessionRef: null },
    select: { id: true, status: true, updatedAt: true } });
  const operation = await tx.runtimeMemoryPromotionOperation.create({ data: { ...key, meetingId: meeting.id, runtimeSessionId: session.id,
    capturedAt, metricDate: buildMetricDate(capturedAt), metricSnapshot: JSON.stringify(aggregate) } });
  if (candidates.length) await tx.runtimeMemoryPromotionItem.createMany({ data: candidates.map(candidate => ({ operationId: operation.id,
    candidateId: candidate.id, candidateVersion: candidate.updatedAt, candidateStatus: candidate.status })) });
  await writeAuditLog({ workspaceId: actor.workspaceId, userId: actor.userId, actor: actor.channel === "terminal" ? "Operator terminal" : "Workspace member",
    actorType: ActorType.USER, actionType: "MEETING_MEMORY_PROMOTION_STARTED", targetType: "RuntimeMemoryPromotionOperation", targetId: operation.id,
    summary: "发起会议运行时记忆提升", payload: { meetingId: meeting.id, runtimeSessionId: session.id, candidates: candidates.length } }, { client: tx });
  return operation;
}

async function recordItem(tx: Prisma.TransactionClient, operation: RuntimeMemoryPromotionOperation, actor: Actor, candidateId: string) {
  const key = { operationId_candidateId: { operationId: operation.id, candidateId } };
  const item = await tx.runtimeMemoryPromotionItem.findUniqueOrThrow({ where: key });
  if (item.state !== "PENDING") return;
  const session = await tx.runtimeSession.findUnique({ where: { id: operation.runtimeSessionId, workspaceId: operation.workspaceId, meetingId: operation.meetingId },
    select: { id: true } });
  const candidate = await tx.memoryCandidate.findUnique({ where: { id: candidateId, workspaceId: operation.workspaceId,
    runtimeSessionId: operation.runtimeSessionId, memberGatewaySessionRef: null },
    select: { id: true, meetingId: true, memoryItemId: true, updatedAt: true, status: true, reviewerNote: true } });
  if (!session || (candidate?.meetingId && candidate.meetingId !== operation.meetingId)) {
    await tx.runtimeMemoryPromotionItem.update({ where: key, data: { state: "SCOPE_CONFLICT" } });
    return;
  }
  if (!candidate || +candidate.updatedAt !== +item.candidateVersion || candidate.status !== item.candidateStatus) {
    await tx.runtimeMemoryPromotionItem.update({ where: key, data: { state: "CANDIDATE_CHANGED" } });
    return;
  }
  const memory = candidate.memoryItemId ? await tx.memoryItem.findUnique({ where: { id: candidate.memoryItemId, workspaceId: operation.workspaceId },
    select: { meetingId: true } }) : null;
  if (candidate.memoryItemId && (!memory || (memory.meetingId && memory.meetingId !== operation.meetingId))) {
    await tx.runtimeMemoryPromotionItem.update({ where: key, data: { state: "SCOPE_CONFLICT" } });
    return;
  }
  const promotionKey = `${operation.workspaceId}:memory-promotion:${candidate.memoryItemId ?? candidate.id}`;
  const existing = await tx.memoryPromotion.findUnique({ where: { promotionKey },
    select: { id: true, workspaceId: true, runtimeSessionId: true, memoryCandidateId: true, memoryItemId: true } });
  if (existing && (existing.workspaceId !== operation.workspaceId || existing.runtimeSessionId !== session.id ||
      (existing.memoryCandidateId !== null && existing.memoryCandidateId !== candidate.id) || existing.memoryItemId !== candidate.memoryItemId)) {
    await tx.runtimeMemoryPromotionItem.update({ where: key, data: { state: "SCOPE_CONFLICT" } });
    return;
  }
  const disposition: RuntimeMemoryPromotionStatus = candidate.status === "PROMOTED" ? "PROMOTED" : candidate.status === "REJECTED" ? "REJECTED" : "DEFERRED";
  const rationale = candidate.reviewerNote ?? {
    PROMOTED: "A prior verified promotion is reflected in the explicit ledger.",
    REJECTED: "The candidate was rejected in review.",
    DEFERRED: "The candidate has no recorded promotion in review.",
  }[disposition];
  const data = { memoryCandidateId: candidate.id, memoryItemId: candidate.memoryItemId, status: disposition, rationale };
  const promotion = existing ? await tx.memoryPromotion.update({ where: { id: existing.id }, data })
    : await tx.memoryPromotion.create({ data: { ...data, workspaceId: operation.workspaceId, runtimeSessionId: session.id, promotionKey } });
  if (disposition === "PROMOTED") {
    const event = await tx.runtimeEvent.findFirst({ where: { workspaceId: operation.workspaceId, meetingId: operation.meetingId,
      relatedObjectType: "MemoryPromotion", relatedObjectId: promotion.id, eventType: "memory-promotion.approved" }, select: { id: true } });
    if (!event) await recordExplicitRuntimeMemoryPromotion({ workspaceId: operation.workspaceId, meetingId: operation.meetingId,
      runtimeSessionId: session.id, promotionId: promotion.id, candidateId, memoryItemId: candidate.memoryItemId }, tx);
  }
  await tx.runtimeMemoryPromotionItem.update({ where: key, data: { state: "RECORDED", promotionId: promotion.id,
    disposition, createdPromotion: existing === null } });
  await writeAuditLog({ workspaceId: actor.workspaceId, userId: actor.userId, actor: actor.channel === "terminal" ? "Operator terminal" : "Workspace member",
    actorType: ActorType.USER, actionType: "MEETING_MEMORY_PROMOTION_RECORDED", targetType: "MemoryPromotion", targetId: promotion.id,
    summary: "记录会议运行时记忆处理结果", payload: { operationId: operation.id, candidateId, disposition } }, { client: tx });
}

async function finishMetrics(tx: Prisma.TransactionClient, operation: RuntimeMemoryPromotionOperation, actor: Actor) {
  const current = await tx.runtimeMemoryPromotionOperation.findUniqueOrThrow({ where: { id: operation.id } });
  if (current.metricsState !== "PENDING") return;
  const pending = await tx.runtimeMemoryPromotionItem.count({ where: { operationId: operation.id, state: "PENDING" } });
  if (pending) return;
  const key = { workspaceId: operation.workspaceId, metricDate: operation.metricDate };
  const existing = await tx.coordinationMetricsDaily.findUnique({ where: { workspaceId_metricDate: key }, select: { updatedAt: true } });
  const state = existing && existing.updatedAt > operation.capturedAt ? "NEWER_SNAPSHOT_KEPT" : "RECORDED";
  if (state === "RECORDED") {
    const metrics = snapshotSchema.parse(JSON.parse(operation.metricSnapshot));
    const data = { ...metrics, updatedAt: operation.capturedAt };
    await tx.coordinationMetricsDaily.upsert({ where: { workspaceId_metricDate: key }, update: data, create: { ...key, ...data } });
  }
  await tx.runtimeMemoryPromotionOperation.update({ where: { id: operation.id }, data: { metricsState: state } });
  await writeAuditLog({ workspaceId: actor.workspaceId, userId: actor.userId, actor: actor.channel === "terminal" ? "Operator terminal" : "Workspace member",
    actorType: ActorType.USER, actionType: "MEETING_MEMORY_PROMOTION_METRICS_FINALIZED", targetType: "RuntimeMemoryPromotionOperation", targetId: operation.id,
    summary: "结算会议运行时记忆指标", payload: { metricDate: operation.metricDate.toISOString(), state } }, { client: tx });
}

async function view(tx: Prisma.TransactionClient, operation: RuntimeMemoryPromotionOperation, key: string, cursor: string | null) {
  const current = await tx.runtimeMemoryPromotionOperation.findUniqueOrThrow({ where: { id: operation.id } });
  const where = { operationId: operation.id };
  const [totalCandidates, createdPromotions, pending, page] = await Promise.all([
    tx.runtimeMemoryPromotionItem.count({ where }),
    tx.runtimeMemoryPromotionItem.count({ where: { ...where, createdPromotion: true } }),
    tx.runtimeMemoryPromotionItem.count({ where: { ...where, state: "PENDING" } }),
    tx.runtimeMemoryPromotionItem.findMany({ where: { ...where, ...(cursor ? { candidateId: { gt: cursor } } : {}) },
      select: { candidateId: true, state: true, promotionId: true, disposition: true }, orderBy: { candidateId: "asc" }, take: pageSize + 1 }),
  ]);
  const items = page.slice(0, pageSize).map(item => ({
    candidateId: runtimePromotionReference.parse(item.candidateId),
    promotionId: item.promotionId === null ? null : runtimePromotionReference.parse(item.promotionId),
    state: item.state,
    disposition: item.disposition,
  }));
  return { operationKey: key, meetingId: runtimePromotionReference.parse(operation.meetingId),
    runtimeSessionId: runtimePromotionReference.parse(operation.runtimeSessionId), capturedAt: operation.capturedAt,
    metricDate: operation.metricDate, metricsState: current.metricsState, createdPromotions, totalCandidates, pending, items,
    nextCursor: page[pageSize] ? items[pageSize - 1].candidateId : null };
}

export type RuntimePromotionResult = Awaited<ReturnType<typeof view>>;

async function terminalAccess(tx: Prisma.TransactionClient, resolve: TerminalCaller): Promise<Context | Response> {
  const caller = await resolve(tx);
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") return new Response(null, { status: 404, headers });
  if (!canReviewWorkspaceRuntime(caller.membership.role)) return refuseBusinessActionRole(caller, tx);
  return { caller, actor: { workspaceId: caller.workspace.id, userId: caller.user.id, channel: "terminal" } };
}

async function browserAccess(tx: Prisma.TransactionClient, session: BrowserSession): Promise<Context | Response> {
  const { workspace, user, membership } = session;
  const now = await aiDeviceNow(tx);
  const credential = await tx.authSession.findUnique({ where: { id: session.authSessionId, activeWorkspaceId: workspace.id, userId: user.id,
    revokedAt: null, expiresAt: { gt: now } }, select: { id: true } });
  if (!credential) return missing("forbidden", 403);
  const live = await tx.membership.findUnique({ where: { id: membership.id, workspaceId: workspace.id, userId: user.id, status: MembershipStatus.ACTIVE },
    select: { role: true, accessScope: true } });
  if (!live || externalScopeOf(live) !== null || !canReviewWorkspaceRuntime(live.role)) return missing("forbidden", 403);
  return { actor: { workspaceId: workspace.id, userId: user.id, channel: "browser" } };
}

async function execute(target: Target, authorize: Authorize, legacy = false) {
  try {
    const operation = await transaction(async tx => {
      const access = await authorize(tx);
      return access instanceof Response ? access : begin(tx, access.actor, target);
    });
    if (operation instanceof Response) return operation;
    const pending = await db.runtimeMemoryPromotionItem.findMany({ where: { operationId: operation.id, state: "PENDING" },
      select: { candidateId: true }, orderBy: { candidateId: "asc" }, take: legacy ? undefined : pageSize });
    for (const item of pending) {
      try {
        const refused = await transaction(async tx => {
          const access = await authorize(tx);
          if (access instanceof Response) return access;
          if (access.actor.workspaceId !== operation.workspaceId || access.actor.userId !== operation.actorUserId) return missing("forbidden", 403);
          if (!await authorizedMeeting(tx, access.actor.workspaceId, operation.meetingId)) return missing("meeting_not_found");
          await recordItem(tx, operation, access.actor, item.candidateId);
        });
        if (refused) return unavailable();
      } catch (error) {
        reportFailure("item", error);
        break;
      }
    }
    try {
      const refusal = await transaction(async tx => {
        const access = await authorize(tx);
        if (access instanceof Response) return access;
        if (access.actor.workspaceId !== operation.workspaceId || access.actor.userId !== operation.actorUserId) return missing("forbidden", 403);
        if (!await authorizedMeeting(tx, access.actor.workspaceId, operation.meetingId)) return missing("meeting_not_found");
        await finishMetrics(tx, operation, access.actor);
      });
      if (refusal) return unavailable();
    } catch (error) {
      reportFailure("metrics", error);
    }
    // After preparation succeeds, refusals describe the live caller, not the
    // operation's history. Only the original result lookup may settle it.
    const answer = await operationResult(target, null, authorize, false);
    return answer.ok ? answer : unavailable();
  } catch (error) {
    reportFailure("operation", error);
    return unavailable();
  }
}

async function operationResult(target: Target, cursor: string | null, authorize: Authorize, audit: boolean) {
  try {
    return await transaction(async tx => {
      const access = await authorize(tx);
      if (access instanceof Response) return access;
      const meeting = await authorizedMeeting(tx, access.actor.workspaceId, target.meetingId);
      if (!meeting) return missing("meeting_not_found");
      const operation = await tx.runtimeMemoryPromotionOperation.findUnique({ where: { workspaceId_actorUserId_operationDigest: keyFor(access.actor, target.operationKey) } });
      if (!operation || operation.meetingId !== meeting.id) return missing("operation_not_found");
      const read = () => view(tx, operation, target.operationKey, cursor);
      if (audit && access.caller) return auditedBusinessActionRead(access.caller, read, undefined, tx);
      return Response.json({ success: true, data: await read() }, { headers });
    });
  } catch (error) {
    reportFailure("result", error);
    return unavailable();
  }
}

export function runTerminalRuntimePromotion(target: Target, resolve: TerminalCaller) {
  return execute(target, tx => terminalAccess(tx, resolve));
}

export function readTerminalRuntimePromotion(target: Target, cursor: string | null, resolve: TerminalCaller) {
  return operationResult(target, cursor, tx => terminalAccess(tx, resolve), true);
}

export function runBrowserRuntimePromotion(target: { meetingId: string; operationKey?: string }, session: BrowserSession) {
  return execute({ meetingId: target.meetingId, operationKey: target.operationKey ?? randomUUID() }, tx => browserAccess(tx, session), !target.operationKey);
}

export async function readBrowserRuntimePromotion(target: Target, cursor: string | null) {
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return missing("forbidden", 403);
  return operationResult(target, cursor, tx => browserAccess(tx, session), false);
}
