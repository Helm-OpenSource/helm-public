import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { ActorType, MembershipStatus, Prisma, SourceType, type MeetingMemoryWriteReceipt } from "@prisma/client";
import { z } from "zod";
import { type BusinessActionRouteCaller, auditedBusinessActionRead, refuseBusinessActionRole } from "@/lib/ai-device/business-action-caller";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { writeAuditLog } from "@/lib/audit";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { isWriteConflictError, runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { recordBlockerDelta, recordCommitmentDelta } from "@/lib/evolution/delta-event.service";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";
import { readBoundedRequestBytes } from "@/lib/http/bounded-request-bytes";
import { canManageWorkspaceMemory } from "./permissions";
import { createBlockerSchema, createCommitmentSchema } from "./schemas";
import { deriveCommitmentStatus } from "./shared";

export const meetingMemoryOperation = z.uuid().transform((key) => key.toLowerCase());
const text = z.string().trim().min(2).max(191);
const blocker = z.strictObject({
  operationKey: meetingMemoryOperation, kind: z.literal("blocker"), title: text, blockerText: text, blockerType: text,
  severity: createBlockerSchema.shape.severity.unwrap().default(70) });
const commitment = z.strictObject({
  operationKey: meetingMemoryOperation, kind: z.literal("commitment"), title: text, commitmentText: text,
  dueDate: createCommitmentSchema.shape.dueDate.nullable().default(null),
  priority: createCommitmentSchema.shape.priority.unwrap().default(60) });
const meetingMemoryInput = z.discriminatedUnion("kind", [blocker, commitment]);
export type MeetingMemoryInput = z.input<typeof meetingMemoryInput>;
type Mutation = z.output<typeof meetingMemoryInput>;
type Actor = { workspaceId: string; userId: string; channel: "browser" | "terminal" };
type Resolve = (client: Prisma.TransactionClient) => Promise<BusinessActionRouteCaller>;
const headers = { "Cache-Control": "no-store" };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const actorContext = (actor: Actor, meetingId: string) => ({ workspaceId: actor.workspaceId, actorId: actor.userId,
  actorType: ActorType.USER, sourcePage: `/meetings/${meetingId}` });
const scopedMeeting = (tx: Prisma.TransactionClient, workspaceId: string, id: string) =>
  tx.meeting.findUnique({ where: { id, workspaceId }, select: { id: true } });

function transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return runWithWriteConflictRetry(() => db.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: error => isWriteConflictError(error) || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"),
  });
}

function receiptKey(actor: Actor, operationKey: string) {
  return { workspaceId: actor.workspaceId, actorUserId: actor.userId, operationDigest: digest(operationKey) };
}

function outcome(receipt: MeetingMemoryWriteReceipt, operationKey: string) {
  return { operationKey, meetingId: receipt.meetingId, recordId: receipt.recordId, createdAt: receipt.createdAt,
    kind: receipt.kind === "BLOCKER" ? "blocker" as const : "commitment" as const, status: receipt.initialStatus,
    state: "created" as const, delta: "recorded" as const,
    evolution: receipt.evolutionRefreshedAt ? "complete" as const : "pending" as const };
}

async function create(tx: Prisma.TransactionClient, actor: Actor, meetingId: string, input: Mutation) {
  const meeting = await scopedMeeting(tx, actor.workspaceId, meetingId);
  if (!meeting) return { state: "meeting_not_found" as const };
  const { operationKey, ...parameters } = input;
  const key = receiptKey(actor, operationKey);
  const payloadDigest = digest(JSON.stringify([meeting.id, parameters]));
  const prior = await tx.meetingMemoryWriteReceipt.findUnique({ where: { workspaceId_actorUserId_operationDigest: key } });
  if (prior) return prior.payloadDigest === payloadDigest ? { state: "committed" as const, receipt: prior }
    : { state: "idempotency_conflict" as const };
  const source = { workspaceId: actor.workspaceId, sourceType: SourceType.MEETING, sourceId: meeting.id, relatedMeetingId: meeting.id };
  const context = actorContext(actor, meeting.id);
  let recordId: string, deltaEventId: string, kind: "BLOCKER" | "COMMITMENT", initialStatus: "OPEN" | "OVERDUE" = "OPEN";
  if (input.kind === "blocker") {
    const record = await tx.blocker.create({ data: { ...source, title: input.title, blockerText: input.blockerText,
      blockerType: input.blockerType, severity: input.severity } });
    const delta = await recordBlockerDelta({ ...context, blockerId: record.id, eventType: "blocker_created",
      blockerType: record.blockerType, title: record.title, severity: record.severity }, tx);
    recordId = record.id;
    deltaEventId = delta.id;
    kind = "BLOCKER";
  } else {
    const dueDate = input.dueDate ? new Date(input.dueDate) : null;
    initialStatus = deriveCommitmentStatus({ dueDate }) === "OVERDUE" ? "OVERDUE" : "OPEN";
    const record = await tx.commitment.create({ data: { ...source, title: input.title, commitmentText: input.commitmentText,
      ownerUserId: actor.userId, dueDate, priority: input.priority, confidence: 72, status: initialStatus, overdueFlag: initialStatus === "OVERDUE" } });
    const delta = await recordCommitmentDelta({ ...context, commitmentId: record.id, previousStatus: null, nextStatus: record.status,
      eventType: record.status === "OVERDUE" ? "commitment_overdue" : "commitment_status_updated", title: record.title }, tx);
    recordId = record.id;
    deltaEventId = delta.id;
    kind = "COMMITMENT";
  }
  const receipt = await tx.meetingMemoryWriteReceipt.create({ data: { ...key, payloadDigest, meetingId: meeting.id,
    kind, recordId, initialStatus, deltaEventId } });
  await writeAuditLog({ workspaceId: actor.workspaceId, userId: actor.userId, actor: actor.channel === "terminal" ? "Operator terminal" : "Workspace member",
    actorType: ActorType.USER, actionType: kind === "BLOCKER" ? "BLOCKER_CREATED" : "COMMITMENT_CREATED",
    targetType: kind === "BLOCKER" ? "Blocker" : "Commitment", targetId: recordId, sourcePage: context.sourcePage,
    summary: kind === "BLOCKER" ? "新增会议阻碍" : "新增会议承诺", relatedObjectType: "Meeting", relatedObjectId: meeting.id,
    payload: { receiptId: receipt.id, deltaEventId } }, { client: tx });
  return { state: "committed" as const, receipt };
}

// A recoverable attempt may recompute derived suggestions. It cannot create another source record, delta, or audit.
async function completeEvolution(receipt: MeetingMemoryWriteReceipt, actor: Actor) {
  if (receipt.evolutionRefreshedAt) return receipt;
  const attempt = randomUUID();
  try {
    const claim = await transaction(async tx => {
      const now = await aiDeviceNow(tx);
      return tx.meetingMemoryWriteReceipt.updateMany({ where: { id: receipt.id, evolutionRefreshedAt: null,
        OR: [{ evolutionLeaseUntil: null }, { evolutionLeaseUntil: { lte: now } }] },
      data: { evolutionAttemptId: attempt, evolutionLeaseUntil: new Date(+now + 120_000) } });
    });
    if (claim.count === 0) return await db.meetingMemoryWriteReceipt.findUnique({ where: { id: receipt.id } }) ?? receipt;
    await refreshEvolutionState({ ...actorContext(actor, receipt.meetingId), trigger: receipt.kind === "BLOCKER" ? "blocker_created" : "commitment_created" });
    const finished = await transaction(async tx => {
      const now = await aiDeviceNow(tx);
      const write = await tx.meetingMemoryWriteReceipt.updateMany({ where: { id: receipt.id, evolutionAttemptId: attempt, evolutionRefreshedAt: null },
        data: { evolutionAttemptId: null, evolutionLeaseUntil: null, evolutionRefreshedAt: now } });
      return write.count === 1 ? now : null;
    });
    if (finished) return { ...receipt, evolutionRefreshedAt: finished };
  } catch {
    await db.meetingMemoryWriteReceipt.updateMany({ where: { id: receipt.id, evolutionAttemptId: attempt },
      data: { evolutionAttemptId: null, evolutionLeaseUntil: null } }).catch(() => {});
  }
  return receipt;
}

async function lookup(tx: Prisma.TransactionClient, actor: Actor, meetingId: string, key: string) {
  const record = await tx.meetingMemoryWriteReceipt.findUnique({ where: { workspaceId_actorUserId_operationDigest: receiptKey(actor, key) } });
  return record?.meetingId === meetingId ? outcome(record, key) : null;
}

type BrowserSession = NonNullable<Awaited<ReturnType<typeof getCurrentWorkspaceSessionOrNull>>>;
async function browserActor(tx: Prisma.TransactionClient, session: BrowserSession): Promise<Actor | null> {
  const { user, membership, workspace } = session;
  const now = await aiDeviceNow(tx);
  const credential = await tx.authSession.findUnique({ where: { id: session.authSessionId, userId: user.id, activeWorkspaceId: workspace.id,
    revokedAt: null, expiresAt: { gt: now } }, select: { id: true } });
  if (!credential) return null;
  const live = await tx.membership.findUnique({ where: { id: membership.id, userId: user.id, workspaceId: workspace.id,
    status: MembershipStatus.ACTIVE }, select: { role: true, accessScope: true } });
  if (!live || externalScopeOf(live) !== null || !canManageWorkspaceMemory(live.role)) return null;
  return { workspaceId: workspace.id, userId: user.id, channel: "browser" };
}

export async function createMeetingMemoryFromBrowser(meetingId: string, raw: unknown) {
  const input = meetingMemoryInput.safeParse(raw);
  if (!input.success) return { state: "invalid_input" as const };
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return { state: "forbidden" as const };
  try {
    const mutation = await transaction(async tx => {
      const actor = await browserActor(tx, session);
      return actor ? { actor, result: await create(tx, actor, meetingId, input.data) } : null;
    });
    if (!mutation) return { state: "forbidden" as const };
    if (mutation.result.state !== "committed") return mutation.result;
    return { state: "committed" as const,
      data: outcome(await completeEvolution(mutation.result.receipt, mutation.actor), input.data.operationKey) };
  } catch { return { state: "temporarily_unavailable" as const }; }
}

export async function readMeetingMemoryFromBrowser(meetingId: string, raw: unknown) {
  const key = meetingMemoryOperation.safeParse(raw);
  if (!key.success) return { state: "invalid_input" as const };
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return { state: "forbidden" as const };
  try {
    return await transaction(async tx => {
      const actor = await browserActor(tx, session);
      if (!actor) return { state: "forbidden" as const };
      const meeting = await scopedMeeting(tx, actor.workspaceId, meetingId);
      if (!meeting) return { state: "meeting_not_found" as const };
      const data = await lookup(tx, actor, meeting.id, key.data);
      return data ? { state: "committed" as const, data } : { state: "operation_not_found" as const };
    });
  } catch { return { state: "temporarily_unavailable" as const }; }
}

function fail(code: string, status: number) {
  return Response.json({ error: { code } }, { status, headers });
}

async function terminalActor(tx: Prisma.TransactionClient, resolve: Resolve) {
  const caller = await resolve(tx);
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") return new Response(null, { status: 404, headers });
  if (!canManageWorkspaceMemory(caller.membership.role)) return refuseBusinessActionRole(caller, tx);
  const actor: Actor = { workspaceId: caller.workspace.id, userId: caller.user.id, channel: "terminal" };
  return { actor, caller };
}

export async function postMeetingMemory(request: Request, meetingId: string, kind: Mutation["kind"], resolve: Resolve) {
  const body = await readBoundedRequestBytes(request.body, { maxBytes: 4096, timeoutMs: 3000 });
  let raw: unknown;
  if (body.ok) {
    try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)); } catch { /* reported as invalid_input below */ }
  }
  const input = meetingMemoryInput.safeParse(raw);
  try {
    const mutation = await transaction(async tx => {
      const access = await terminalActor(tx, resolve);
      if (access instanceof Response) return access;
      if (!input.success || input.data.kind !== kind) return fail("invalid_input", 400);
      const result = await create(tx, access.actor, meetingId, input.data);
      if (result.state !== "committed") return fail(result.state, result.state === "meeting_not_found" ? 404 : 409);
      return { receipt: result.receipt, actor: access.actor, operationKey: input.data.operationKey };
    });
    if (mutation instanceof Response) return mutation;
    const data = outcome(await completeEvolution(mutation.receipt, mutation.actor), mutation.operationKey);
    return Response.json({ success: true, data }, { headers });
  } catch { return fail("temporarily_unavailable", 503); }
}

export async function getMeetingMemoryResult(request: Request, meetingId: string, resolve: Resolve) {
  const operation = meetingMemoryOperation.safeParse(new URL(request.url).searchParams.get("operationKey"));
  try {
    return await transaction(async tx => {
      const access = await terminalActor(tx, resolve);
      if (access instanceof Response) return access;
      if (!operation.success) return fail("invalid_input", 400);
      const meeting = await scopedMeeting(tx, access.actor.workspaceId, meetingId);
      if (!meeting) return fail("meeting_not_found", 404);
      return auditedBusinessActionRead(access.caller, () => lookup(tx, access.actor, meeting.id, operation.data),
        () => fail("operation_not_found", 404), tx);
    });
  } catch { return fail("temporarily_unavailable", 503); }
}
