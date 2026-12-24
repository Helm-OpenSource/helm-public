import "server-only";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ActorType, Prisma, type PrismaClient, type PlatformBillingOperation } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { findPlatformFinanceActorInTransaction } from "../bank-receipts/bank-receipts";
import { changeSpendGrantInTransaction, SpendGrantRefusal } from "../grants/price-grants";
import { resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { readApprovedBillingPrice } from "../platform/approved-price";
import { readyGeneration } from "./rollout";
import { activeLineage, begins, describeWindow, ends, meterWindows, overlapsMeter, RENEWAL, sharedLimits, successorId } from "./windows";

export const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/);
const version = z.int().positive().max(2147483647);
const utc = z.iso.datetime({ precision: 3 }).regex(/^[1-9]/);
const entry = z.strictObject({
  kind: z.literal(RENEWAL), workspaceId: ref, payerAccountId: ref, expectedPayerVersion: version,
  bindingId: ref, expectedBindingVersion: version, previousGrantId: ref, expectedGrantVersion: version,
  productCode: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/), billingEventRef: ref,
  meterUnit: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), priceVersionId: ref,
  priceContentHash: z.string().regex(/^[a-f0-9]{64}$/), validFrom: utc, validUntil: utc,
}).refine(r => r.validFrom < r.validUntil);
export const renewalList = z.strictObject({ evidenceRef: ref, entries: z.array(entry).min(1).max(500) })
  .refine(({ entries }) => new Set(entries.map(e => e.previousGrantId)).size === entries.length);
type Request = z.infer<typeof entry>;
// Server-derived only. Keep the issuer's request schema closed to caller-supplied limits.
const budgetSchema = z.strictObject({
  budgetGrantId: ref, lineageHash: z.string().regex(/^[a-f0-9]{64}$/),
  perChargeLimitFen: z.string(), dailyLimitFen: z.string(), monthlyLimitFen: z.string(),
});
type Budget = z.infer<typeof budgetSchema>;
const actionSchema = z.discriminatedUnion("command", [
  z.strictObject({ command: z.literal("draft"), actorUserId: ref }),
  z.strictObject({ command: z.literal("check"), actorUserId: ref }),
  z.strictObject({ command: z.literal("review"), actorUserId: ref, decision: z.enum(["approve", "reject"]), reviewEvidenceRef: ref }),
]);
export type Action = z.infer<typeof actionSchema>;

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export class RenewalRefusal extends Error {}
export function refuse(code: string): never { throw new RenewalRefusal(code); }
export function refusalCode(error: unknown) {
  if (error instanceof RenewalRefusal || error instanceof SpendGrantRefusal) return error.message;
  if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) return "platform_write_conflict";
  return "unavailable";
}

type Tx = Prisma.TransactionClient;
async function verify(tx: Tx, request: Request, payer: { id: string; version: number; governingWorkspaceId: string | null;
  status: string; kind: string; billingMode: string } | undefined) {
  if (!payer || payer.id !== request.payerAccountId || payer.governingWorkspaceId !== request.workspaceId ||
      payer.kind !== "enterprise_contract" || payer.status !== "active") refuse("payer_account_unavailable");
  if (payer.version !== request.expectedPayerVersion) refuse("payer_version_conflict");
  const [workspace] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM Workspace WHERE id = ${request.workspaceId}
    AND status = 'ACTIVE' AND workspaceClass <> 'HELM_RESERVED' FOR SHARE`;
  if (workspace?.id !== request.workspaceId) refuse("workspace_unavailable");
  const binding = await resolvePayerForWorkspaceInTransaction(tx, request.workspaceId).catch((error: unknown) => {
    if (error instanceof Error && error.message === "payer_unresolved") refuse("payer_unresolved");
    throw error;
  });
  if (binding.payerAccountId !== payer.id || binding.bindingId !== request.bindingId ||
      binding.bindingVersion !== request.expectedBindingVersion) refuse("payer_binding_conflict");

  const rows = await meterWindows(tx, payer.id, request);
  const old = rows.find(row => row.id === request.previousGrantId);
  if (!old) refuse("grant_unavailable");
  if (old.state !== "active") refuse("grant_not_active");
  if (old.version !== request.expectedGrantVersion) refuse("grant_version_conflict");
  if (rows.some(row => row.id === successorId(old.id))) refuse("grant_already_renewed");
  const from = new Date(request.validFrom), until = new Date(request.validUntil);
  if (ends(old) !== +from || begins(old) >= +from) refuse("grant_window_discontinuous");
  if (old.dbNow >= from) refuse("grant_renewal_late");
  const before = new Date(+from - 1);
  const chain = activeLineage(rows, before);
  if (chain[0].id !== old.id) refuse("grant_not_active");
  if (overlapsMeter(rows, +from, +until)) refuse("grant_window_overlap");

  const input = { productCode: request.productCode, billingEventRef: request.billingEventRef,
    meterUnit: request.meterUnit, quantity: BigInt(1) };
  await readApprovedBillingPrice(tx, { ...input, at: before, priceVersionId: old.priceVersionId, priceContentHash: old.priceContentHash });
  const price = await readApprovedBillingPrice(tx, { ...input, at: from, priceVersionId: request.priceVersionId,
    priceContentHash: request.priceContentHash });
  if (price.productId !== old.productId || price.productCode !== request.productCode || price.reviewedAt > old.dbNow ||
      (price.effectiveUntil && price.effectiveUntil < until)) refuse("price_version_not_effective");
  const limits = sharedLimits(chain);
  const budget = { budgetGrantId: chain[chain.length - 1].id,
    lineageHash: digest(chain.map(row => [row.id, row.version])),
    perChargeLimitFen: String(limits.perChargeLimitFen), dailyLimitFen: String(limits.dailyLimitFen),
    monthlyLimitFen: String(limits.monthlyLimitFen) };
  return { limits, budget, productId: price.productId, preview: {
    previous: describeWindow(old), ...budget, billingMode: payer.billingMode,
    priceVersion: price.version, priceOperationId: price.operationId,
    approvalRef: price.approvalRef, priceReviewEvidenceRef: price.reviewEvidenceRef,
    effectiveFrom: price.effectiveFrom, effectiveUntil: price.effectiveUntil,
  } };
}

async function audit(tx: Tx, reserved: string, op: PlatformBillingOperation, actor: string, listSha: string, readerGeneration?: string | null) {
  const actionType = "BILLING_PLATFORM_OPERATION_" + op.state.toUpperCase();
  for (const workspaceId of [reserved, op.workspaceId]) {
    await writeAuditLog({ workspaceId, userId: actor, actor, actorType: ActorType.USER, actionType,
      targetType: "PlatformBillingOperation", targetId: op.id, sourcePage: "/billing/platform-operations",
      summary: "Spend grant renewal " + op.state, payload: { ...(readerGeneration && { readerGeneration }), request: op.request, evidenceRef: op.evidenceRef,
        reviewEvidenceRef: op.reviewEvidenceRef, resultRef: op.resultRef, batchRef: "list-sha256:" + listSha } }, { client: tx });
  }
}

/** Locks in platform order. A terminal decision is a historical receipt even after a later pause or rebinding.
 * Rejection stays possible for a stale draft. Only a fresh draft or approval can create new facts. */
export function processRenewal(client: PrismaClient, input: Action, evidenceRef: string, data: Request,
  listSha: string, expectedPlan?: string) {
  const parsed = entry.safeParse(data), actor = actionSchema.safeParse(input);
  if (!parsed.success || !actor.success || !ref.safeParse(evidenceRef).success) refuse("platform_operation_input_invalid");
  const request = parsed.data, action = actor.data;
  const { actorUserId, command } = action;
  const { workspaceId, payerAccountId, previousGrantId, kind } = request;
  const operationKey = "pbo:" + RENEWAL + ":" + digest({ v: 1, evidenceRef, kind, workspaceId, previousGrantId }).slice(0, 40);
  const hashRequest = (budget?: Budget) => budget ? digest({ v: 2, evidenceRef, ...request, budget })
    : digest({ v: 1, evidenceRef, ...request });
  return client.$transaction(async tx => {
    const reserved = await findPlatformFinanceActorInTransaction(tx, actorUserId,
      command === "check" ? ["maker", "checker"] : [command === "draft" ? "maker" : "checker"]);
    if (!reserved) refuse("platform_operation_forbidden");
    const approve = command === "review" && action.decision === "approve";
    // Share-lock both roles before the payer. A revoked maker cannot leave a live draft for later approval.
    const head = approve ? await tx.platformBillingOperation.findUnique({ where: { operationKey },
      select: { draftedByUserId: true, state: true } }) : null;
    const maker = head?.state === "drafted" && await findPlatformFinanceActorInTransaction(tx, head.draftedByUserId, ["maker"]);
    const [payer] = await tx.$queryRaw<Array<{ id: string; version: number; kind: string; status: string;
      governingWorkspaceId: string | null; billingMode: string }>>`SELECT id, version, kind, status, governingWorkspaceId, billingMode
        FROM PayerAccount WHERE id = ${payerAccountId} FOR UPDATE`;
    const [op] = await tx.$queryRaw<PlatformBillingOperation[]>`SELECT * FROM PlatformBillingOperation
      WHERE operationKey = ${operationKey} FOR UPDATE`;
    // Read v1 decisions and allow rejection of old pending operations, but never approve an unpinned draft.
    const saved = budgetSchema.optional().safeParse((op?.request as Prisma.JsonObject | undefined)?.budget);
    if (!saved.success) refuse("platform_operation_conflict");
    const pinned = saved.data;
    if (op && (op.contentHash !== hashRequest(pinned) || op.payerAccountId !== payerAccountId || op.workspaceId !== workspaceId ||
        op.evidenceRef !== evidenceRef || op.kind !== kind || !isDeepStrictEqual(op.request,
          pinned ? { ...request, budget: pinned } : request))) refuse("platform_operation_conflict");
    const base = { ...request, operationKey, evidenceRef };
    const receipt = async (row: PlatformBillingOperation, replayed: boolean, budget = pinned) => {
      const windows = await meterWindows(tx, payerAccountId, request);
      const previous = windows.find(g => g.id === previousGrantId);
      const successor = windows.find(g => g.id === row.resultRef);
      if (row.state === "applied" && (!previous || !successor || successor.id !== successorId(previousGrantId))) refuse("grant_unavailable");
      return { ...base, operationId: row.id, state: row.state, reviewEvidenceRef: row.reviewEvidenceRef,
        reviewedAt: row.reviewedAt, previous: previous ? describeWindow(previous) : null,
        successor: successor ? describeWindow(successor) : null, budget: budget ?? null, replayed };
    };
    if (command === "check") {
      if (!op) refuse("platform_operation_unavailable");
      return receipt(op, false);
    }
    if (command === "draft" && op) {
      if (op.draftedByUserId !== actorUserId) refuse("platform_operation_conflict");
      return receipt(op, true);
    }
    if (command === "review") {
      if (!op) refuse("platform_operation_unavailable");
      if (op.draftedByUserId === actorUserId) refuse("platform_operation_self_review_forbidden");
      if (op.state !== "drafted") {
        if (op.state !== (action.decision === "approve" ? "applied" : "rejected") || op.reviewedByUserId !== actorUserId ||
            op.reviewEvidenceRef !== action.reviewEvidenceRef) refuse("platform_operation_conflict");
        return receipt(op, true);
      }
    }
    if (approve && (maker !== reserved || head?.draftedByUserId !== op.draftedByUserId)) refuse("platform_operation_forbidden");
    const verified = command === "draft" || approve ? await verify(tx, request, payer) : null;
    if (approve && !isDeepStrictEqual(pinned, verified?.budget)) refuse("grant_budget_conflict");
    const readerGeneration = approve ? await readyGeneration(tx) : null;
    if (approve && !readerGeneration) refuse("renewal_readers_not_ready");
    const plan = { ...base, ...(readerGeneration && { readerGeneration }), operationId: op?.id ?? null, state: op?.state ?? null, ...verified?.preview };
    if (expectedPlan === undefined) return plan;
    if (digest(plan) !== expectedPlan) refuse("plan_sha_mismatch");
    if (command === "draft") {
      if (!verified) refuse("grant_budget_conflict");
      const drafted = await tx.platformBillingOperation.create({ data: { kind, workspaceId, payerAccountId,
        request: { ...request, budget: verified.budget }, evidenceRef, draftedByUserId: actorUserId,
        operationKey, contentHash: hashRequest(verified.budget) } });
      await audit(tx, reserved, drafted, actorUserId, listSha);
      return receipt(drafted, false, verified.budget);
    }
    let resultRef: string | null = null;
    if (verified) {
      const common = { actorUserId, evidenceRef };
      // The ordinary creator allocates an opaque id. Only this reviewed path can choose the successor PK.
      // Insert disabled, with inherited limits, then use the normal platform-checker activation in this transaction.
      const limits = [verified.limits.perChargeLimitFen, verified.limits.dailyLimitFen, verified.limits.monthlyLimitFen].map(String);
      const grant = await tx.spendGrant.create({ data: { id: successorId(previousGrantId), payerAccountId,
        productId: verified.productId, priceVersionId: request.priceVersionId, validFrom: new Date(request.validFrom),
        validUntil: new Date(request.validUntil), ...verified.limits, operationKey: "platform-op:" + op.id,
        contentHash: digest({ v: 2, operationId: op.id, contentHash: op.contentHash, limits }), createdByUserId: actorUserId, evidenceRef } });
      await writeAuditLog({ workspaceId, userId: actorUserId, actor: actorUserId, actorType: ActorType.USER,
        actionType: "BILLING_SPEND_GRANT_CREATED", targetType: "SpendGrant", targetId: grant.id,
        summary: "Created successor spend grant (disabled)", sourcePage: "/billing/platform-operations",
        relatedObjectType: "PayerAccount", relatedObjectId: payerAccountId, payload: { previousGrantId,
          priceVersionId: grant.priceVersionId, state: grant.state, version: grant.version, limits, evidenceRef } }, { client: tx });
      await changeSpendGrantInTransaction(tx, { ...common, grantId: grant.id, expectedVersion: grant.version, action: "activate" },
        "platform_checker");
      resultRef = grant.id;
    }
    const decided = await tx.$executeRaw`UPDATE PlatformBillingOperation SET state = ${approve ? "applied" : "rejected"},
      reviewedByUserId = ${actorUserId}, reviewEvidenceRef = ${action.reviewEvidenceRef}, reviewedAt = UTC_TIMESTAMP(3),
      resultRef = ${resultRef}, version = version + 1, updatedAt = UTC_TIMESTAMP(3)
      WHERE id = ${op.id} AND state = 'drafted' AND version = ${op.version}
        ${approve ? Prisma.sql`AND UTC_TIMESTAMP(3) < ${new Date(request.validFrom)}` : Prisma.empty}`;
    if (decided !== 1) refuse("platform_write_conflict");
    const final = await tx.platformBillingOperation.findUniqueOrThrow({ where: { id: op.id } });
    await audit(tx, reserved, final, actorUserId, listSha, readerGeneration);
    return receipt(final, false);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 10000 });
}
