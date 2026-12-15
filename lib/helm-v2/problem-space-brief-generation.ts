import "server-only";

import { createHash } from "node:crypto";
import { ActorType, EdgeBriefGenerationAction, MembershipStatus, Prisma, type EdgeBriefAudience, type EdgeBriefGenerationReceipt } from "@prisma/client";
import { z } from "zod";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { writeAuditLog } from "@/lib/audit";
import { canManageWorkspaceRuntime } from "@/lib/auth/capture-runtime-governance";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { db } from "@/lib/db";
import { buildProblemSpaceBriefContent, mapProblemSpaceStatusToCoordinationOutcome, problemSpaceBriefAudienceSchema } from "./runtime-upgrade-problem-space";
import { buildProblemSpaceBriefProjection, isProblemSpaceBriefWriteConflict, nextProblemSpaceBriefTime, readProblemSpaceBriefProjection } from "./problem-space-brief-projection";
import { parseRuntimeStringList } from "./runtime-upgrade-reflection";

export const problemSpaceBriefOperationKey = z.uuid().transform((key) => key.toLowerCase());
export const problemSpaceBriefGenerationInput = z.strictObject({
  operationKey: problemSpaceBriefOperationKey,
  audience: problemSpaceBriefAudienceSchema,
  action: z.enum(["generate", "refresh"]),
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const PROBLEM_SPACE_BRIEF_REVISION_HEADER = "x-problem-space-brief-revision";
export type BriefGenerationInput = z.infer<typeof problemSpaceBriefGenerationInput>;

type Target = { workspaceId: string; problemSpaceId: string; audience: EdgeBriefAudience };
type BriefVersion = { id: string; createdAt: Date; updatedAt: Date };
type View = { problemStatus: string; problemUpdatedAt: Date; brief: BriefVersion | null };
export type BriefGenerationActor = { workspaceId: string; userId: string; connectionId: string | null };

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function problemSpaceBriefRevision(target: Target, view: View) {
  return digest(JSON.stringify([target.workspaceId, target.problemSpaceId, target.audience,
    view.problemStatus, view.problemUpdatedAt, view.brief?.id ?? null, view.brief?.updatedAt ?? null]));
}

function receiptKey(actor: BriefGenerationActor, operationKey: string) {
  return {
    workspaceId: actor.workspaceId,
    actorBinding: actor.connectionId ? `terminal:${actor.userId}:${actor.connectionId}` : `browser:${actor.userId}`,
    operationDigest: digest(operationKey),
  };
}

function outcome(receipt: EdgeBriefGenerationReceipt, operationKey: string) {
  const points = readProblemSpaceBriefProjection(receipt.projection, receipt.briefUpdatedAt);
  if (!points) throw new Error("Invalid stored brief projection.");
  return {
    operationKey, state: receipt.action === EdgeBriefGenerationAction.GENERATE ? "generated" : "refreshed",
    audience: receipt.audience, createdAt: receipt.briefCreatedAt, updatedAt: receipt.briefUpdatedAt,
    revision: receipt.revision, points,
  };
}

export function transactProblemSpaceBriefGeneration<T>(change: (tx: Prisma.TransactionClient) => Promise<T>) {
  return runWithWriteConflictRetry(() => db.$transaction(change, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), {
    isConflict: isProblemSpaceBriefWriteConflict,
  });
}

export async function readProblemSpaceBriefGenerationResult(
  tx: Prisma.TransactionClient, actor: BriefGenerationActor, problemSpaceId: string, operationKey: string,
) {
  const receipt = await tx.edgeBriefGenerationReceipt.findUnique({ where: { workspaceId_actorBinding_operationDigest: receiptKey(actor, operationKey) } });
  return receipt?.problemSpaceId === problemSpaceId ? outcome(receipt, operationKey) : null;
}

export async function generateProblemSpaceBrief(
  tx: Prisma.TransactionClient, actor: BriefGenerationActor, problemSpaceId: string, input: BriefGenerationInput,
) {
  const { workspaceId, userId } = actor;
  const { action, audience, expectedRevision, operationKey } = input;
  const key = receiptKey(actor, operationKey);
  const requestDigest = digest(JSON.stringify([problemSpaceId, audience, action, expectedRevision]));
  const prior = await tx.edgeBriefGenerationReceipt.findUnique({ where: { workspaceId_actorBinding_operationDigest: key } });
  if (prior) return prior.requestDigest === requestDigest
    ? { state: "committed" as const, data: outcome(prior, operationKey) }
    : { state: "idempotency_conflict" as const };

  const target = { workspaceId, problemSpaceId, audience };
  const problem = await tx.problemSpace.findFirst({ where: { id: problemSpaceId, workspaceId, runtimeSession: { workspaceId } } });
  if (!problem) return { state: "problem_space_not_found" as const };
  // MySQL can keep an in-flight lock wait beyond Prisma's interactive transaction deadline.
  const [locked] = await tx.$queryRaw<BriefVersion[]>`
    SELECT id, createdAt, updatedAt FROM EdgeBrief
    WHERE workspaceId = ${workspaceId} AND problemSpaceId = ${problemSpaceId}
      AND runtimeSessionId = ${problem.runtimeSessionId} AND audience = ${audience}
    ORDER BY updatedAt DESC, id ASC LIMIT 1 FOR UPDATE NOWAIT
  `;
  const view = { problemStatus: problem.status, problemUpdatedAt: problem.updatedAt, brief: locked ?? null };
  if (problemSpaceBriefRevision(target, view) !== expectedRevision || (action === "generate") !== (view.brief === null))
    return { state: "revision_changed" as const };

  const assignment = await tx.driAssignment.findFirst({ where: { workspaceId, problemSpaceId }, orderBy: { createdAt: "desc" } });
  const coordinationOutcome = mapProblemSpaceStatusToCoordinationOutcome(problem.status);
  const content = buildProblemSpaceBriefContent({ audience, problemSpace: problem, coordinationOutcome,
    evidenceRefs: parseRuntimeStringList(problem.evidenceRefs), assignedUserName: assignment?.assignedUserName ?? problem.ownerHint,
    assignedByName: assignment?.assignedByName, assignmentNote: assignment?.note });
  const recordedAt = await aiDeviceNow(tx);
  const generatedAt = nextProblemSpaceBriefTime(recordedAt, view.brief);
  const projection = JSON.stringify(buildProblemSpaceBriefProjection(problem, coordinationOutcome, "explicit_generation", generatedAt));
  const data = { ...content, title: `${problem.title} (${audience})`, projectionJson: projection, updatedAt: generatedAt };
  const brief = view.brief
    ? await tx.edgeBrief.update({ where: { id: view.brief.id, workspaceId, problemSpaceId, audience,
      updatedAt: view.brief.updatedAt }, data })
    : await tx.edgeBrief.create({ data: { ...data, workspaceId, runtimeSessionId: problem.runtimeSessionId, problemSpaceId, audience,
      briefKey: `${workspaceId}:edge-brief:${problemSpaceId}:${audience}`, createdAt: generatedAt } });

  const receipt = await tx.edgeBriefGenerationReceipt.create({ data: { ...key, actorUserId: userId, requestDigest, problemSpaceId,
    briefId: brief.id, audience, action: action === "generate" ? EdgeBriefGenerationAction.GENERATE : EdgeBriefGenerationAction.REFRESH,
    briefCreatedAt: brief.createdAt, briefUpdatedAt: brief.updatedAt, revision: problemSpaceBriefRevision(target, { ...view, brief }), projection } });
  await writeAuditLog({ workspaceId, userId, actor: actor.connectionId ? "Operator terminal" : "Workspace member", actorType: ActorType.USER,
    actionType: action === "generate" ? "PROBLEM_SPACE_BRIEF_GENERATED" : "PROBLEM_SPACE_BRIEF_REFRESHED",
    targetType: "ProblemSpace", targetId: problemSpaceId, summary: "更新问题空间简报", payload: { audience, receiptId: receipt.id } }, { client: tx });
  return { state: "committed" as const, data: outcome(receipt, operationKey) };
}

export function browserProblemSpaceBriefScope(workspaceId: string, userId: string) {
  return digest(JSON.stringify([workspaceId, userId]));
}

type BrowserSession = NonNullable<Awaited<ReturnType<typeof getCurrentWorkspaceSessionOrNull>>>;
async function browserActor(tx: Prisma.TransactionClient, session: BrowserSession): Promise<BriefGenerationActor | null> {
  const { user, workspace } = session;
  const now = await aiDeviceNow(tx);
  const credential = await tx.authSession.findUnique({ where: { id: session.authSessionId, userId: user.id,
    activeWorkspaceId: workspace.id, revokedAt: null, expiresAt: { gt: now } }, select: { id: true } });
  if (!credential) return null;
  const membership = await tx.membership.findUnique({ where: { id: session.membership.id, userId: user.id,
    workspaceId: workspace.id, status: MembershipStatus.ACTIVE }, select: { role: true, accessScope: true } });
  if (!membership || externalScopeOf(membership) !== null || !canManageWorkspaceRuntime(membership.role)) return null;
  return { workspaceId: workspace.id, userId: user.id, connectionId: null };
}

export async function generateBrowserProblemSpaceBrief(problemSpaceId: string, value: unknown) {
  const input = problemSpaceBriefGenerationInput.safeParse(value);
  if (!input.success) return { state: "invalid_input" as const };
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return { state: "forbidden" as const };
  try {
    return await transactProblemSpaceBriefGeneration(async (tx) => {
      const actor = await browserActor(tx, session);
      if (!actor) return { state: "forbidden" as const };
      return generateProblemSpaceBrief(tx, actor, problemSpaceId, input.data);
    });
  } catch { return { state: "temporarily_unavailable" as const }; }
}

export async function readBrowserProblemSpaceBriefResult(problemSpaceId: string, value: unknown) {
  const operation = problemSpaceBriefOperationKey.safeParse(value);
  if (!operation.success) return { state: "invalid_input" as const };
  const session = await getCurrentWorkspaceSessionOrNull();
  if (!session) return { state: "forbidden" as const };
  try {
    return await transactProblemSpaceBriefGeneration(async (tx) => {
      const actor = await browserActor(tx, session);
      if (!actor) return { state: "forbidden" as const };
      const data = await readProblemSpaceBriefGenerationResult(tx, actor, problemSpaceId, operation.data);
      return data ? { state: "committed" as const, data } : { state: "operation_not_found" as const };
    });
  } catch { return { state: "temporarily_unavailable" as const }; }
}
