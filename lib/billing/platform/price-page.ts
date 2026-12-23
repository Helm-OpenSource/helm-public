import "server-only";
import type { BillingPriceVersion, PlatformBillingOperation, Prisma, PrismaClient } from "@prisma/client";
import { findPlatformFinanceActorInTransaction, type PlatformFinanceRoleName } from "../bank-receipts/bank-receipts";
import { chargeFenForQuantity, SpendGrantRefusal } from "../grants/price-grants";
import { listApprovedPriceProducts } from "./approved-price";
import { parseOperationList } from "./platform-batch";
import { draftPlatformOperation, normalizePlatformOperation, PlatformOperationRefusal, reviewPlatformOperation,
  type PlatformOperationRequest } from "./platform-operations";
import { beijingDateToUtcIso, beijingDayEndToUtcIso, draftEvidenceRef, parsePriceDecision, parsePriceSubmission, PRICE_PAGE_METER_UNITS,
  rejectReasonOf, reviewEvidenceRef, toUnitPriceFraction, type PriceRejectReason, type PriceSubmission } from "./price-page-format";

/**
 * Billing V1 approved-price page service (no route or page here): list, read, submit and decide `price_publish` operations labelled
 * `approved_billing_price`, for a product that already has an approved price. The caller passes the session user as `actorUserId`
 * and, for approvals, a reauthentication; nothing in a request body names an actor or an evidence reference. Writes go only through
 * `draftPlatformOperation` / `reviewPlatformOperation`, which re-check every authority in their own transaction; the reads here
 * only refuse early, so a refusal never spends a password attempt.
 */
type PriceRequest = Extract<PlatformOperationRequest, { kind: "price_publish" }>;
export type PricePageRefusalCode = "price_page_input_invalid" | "price_page_product_unavailable" | "price_page_meter_unsupported" |
  "price_page_version_stale" | "price_page_pending_exists" | "price_page_effective_from_invalid" | "price_page_content_mismatch" |
  "price_page_until_required" | "price_page_effective_until_too_far" | "reauthentication_required" | "password_invalid" | "rate_limited";
export class PricePageRefusal extends Error {
  constructor(readonly code: PricePageRefusalCode) { super(code); this.name = "PricePageRefusal"; }
}
/** Injected by the caller (it needs the session and the global client). Called at most once, only for an approval that passed
 * every other check; anything but "verified", or a throw, stops before the core. */
export type PriceReauthentication = () => Promise<"verified" | "reauthentication_required" | "password_invalid" | "rate_limited">;

const APPROVED = "approved_billing_price" as const;
const EXAMPLE_QUANTITIES = [1, 60, 3600].map(BigInt);
const HISTORY_LIMIT = 100;
/** Three years. An approved window can be neither shortened nor withdrawn, so a mistyped end must not block a product's next price. */
const MAX_WINDOW_MS = 3 * 366 * 86_400_000;
function refuse(code: PricePageRefusalCode): never { throw new PricePageRefusal(code); }
function requireBoundedWindow(from: string, until: string) {
  if (Date.parse(until) - Date.parse(from) > MAX_WINDOW_MS) refuse("price_page_effective_until_too_far");
}
const forbidden = (): never => { throw new PlatformOperationRefusal("platform_operation_forbidden"); };
const unavailable = (): never => { throw new PlatformOperationRefusal("platform_operation_unavailable"); };
function read<T>(client: PrismaClient, body: (tx: Prisma.TransactionClient) => Promise<T>) {
  return client.$transaction(body, { maxWait: 5000, timeout: 10000 });
}
async function dbNow(tx: Prisma.TransactionClient) {
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  return now;
}
async function financeActor(tx: Prisma.TransactionClient, userId: unknown, roles: PlatformFinanceRoleName[]) {
  if (typeof userId !== "string" || userId === "") forbidden();
  return (await findPlatformFinanceActorInTransaction(tx, userId as string, roles)) ?? forbidden();
}
const approvedLabel = (request: Prisma.JsonValue) =>
  !!request && typeof request === "object" && !Array.isArray(request) && request.priceLabel === APPROVED;
async function priceRow(tx: Prisma.TransactionClient, workspaceId: string, operationId: unknown) {
  if (typeof operationId !== "string" || operationId === "" || operationId.length > 191) unavailable();
  const row = await tx.platformBillingOperation.findUnique({ where: { id: operationId as string } });
  if (!row || row.id !== operationId || row.kind !== "price_publish" || row.workspaceId !== workspaceId || !approvedLabel(row.request)) {
    unavailable();
  }
  return row!;
}

/** The stored request re-normalized by the strict list parser (MySQL does not keep JSON key order); null once it no longer parses. */
function canonical(row: PlatformBillingOperation) {
  try {
    const [request] = parseOperationList(Buffer.from(JSON.stringify({ evidenceRef: row.evidenceRef, entries: [row.request] }))).entries;
    const op = normalizePlatformOperation(row.evidenceRef, request);
    return request.kind === "price_publish" && op.operationKey === row.operationKey ? { request, contentHash: op.contentHash } : null;
  } catch { return null; }
}
/** What the page shows is generated from the stored row; `intact` is false when it does not re-derive the stored digest. */
function view(row: PlatformBillingOperation, actorUserId: string) {
  const content = canonical(row);
  return { id: row.id, state: row.state, channel: row.evidenceRef.startsWith("web-draft:") ? "page" as const : "operator" as const,
    mine: row.draftedByUserId === actorUserId, draftedByUserId: row.draftedByUserId, reviewedByUserId: row.reviewedByUserId,
    reviewEvidenceRef: row.reviewEvidenceRef, rejectReason: rejectReasonOf(row.reviewEvidenceRef),
    reviewedAt: row.reviewedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString(), contentHash: row.contentHash,
    intact: content?.contentHash === row.contentHash, request: content?.request ?? null };
}
export type PriceOperationView = ReturnType<typeof view>;
const priceView = (price: BillingPriceVersion) => ({ version: price.version, unitPriceFenNumerator: price.unitPriceFenNumerator.toString(),
  unitPriceDenominator: price.unitPriceDenominator.toString(), effectiveFrom: price.effectiveFrom.toISOString(),
  effectiveUntil: price.effectiveUntil?.toISOString() ?? null });

export function listPriceOperations(client: PrismaClient, input: { actorUserId: string }) {
  return read(client, async tx => {
    if (typeof input?.actorUserId !== "string" || input.actorUserId === "") forbidden();
    const maker = await findPlatformFinanceActorInTransaction(tx, input.actorUserId, ["maker"]);
    const checker = await findPlatformFinanceActorInTransaction(tx, input.actorUserId, ["checker"]);
    const workspaceId = maker ?? checker ?? forbidden();
    const where = { workspaceId, kind: "price_publish", request: { path: "$.priceLabel", equals: APPROVED } };
    const pending = await tx.platformBillingOperation.findMany({ where: { ...where, state: "drafted" }, orderBy: { createdAt: "asc" } });
    const decided = await tx.platformBillingOperation.findMany({ where: { ...where, state: { not: "drafted" } },
      orderBy: { createdAt: "desc" }, take: HISTORY_LIMIT });
    const now = await dbNow(tx);
    const products = (await listApprovedPriceProducts(tx)).map(({ productCode, latestVersion, approved: [latest, ...older] }) => {
      const current = [latest, ...older].find(price => price.effectiveFrom <= now && (!price.effectiveUntil || price.effectiveUntil > now));
      return { productCode, billingEventRef: latest.billingEventRef, meterUnit: latest.meterUnit,
        supported: (PRICE_PAGE_METER_UNITS as readonly string[]).includes(latest.meterUnit), nextVersion: latestVersion + 1,
        latest: priceView(latest), current: current ? priceView(current) : null };
    });
    return { roles: { maker: !!maker, checker: !!checker }, products,
      operations: [...pending, ...decided].map(row => view(row, input.actorUserId)) };
  });
}

/** One operation with the charge for a few example quantities, at the stored fraction and the core's rounding. `firstPrice`: the
 * product has no approved version (once decided: none below this one), so the reviewer has nothing to compare it with. */
export function readPriceOperation(client: PrismaClient, input: { actorUserId: string; operationId: string }) {
  return read(client, async tx => {
    const row = await priceRow(tx, await financeActor(tx, input?.actorUserId, ["maker", "checker"]), input.operationId);
    const operation = view(row, input.actorUserId);
    const price = operation.intact && operation.request ? { unitPriceFenNumerator: BigInt(operation.request.unitPriceFenNumerator),
      unitPriceDenominator: BigInt(operation.request.unitPriceDenominator) } : null;
    const examples = price ? EXAMPLE_QUANTITIES.map(quantity => {
      try { return { quantity: quantity.toString(), chargeFen: chargeFenForQuantity(price, quantity).toString() }; } catch (error) {
        if (error instanceof SpendGrantRefusal) return { quantity: quantity.toString(), chargeFen: null };
        throw error;
      }
    }) : [];
    const request = operation.intact ? operation.request : null;
    const [product] = request ? await listApprovedPriceProducts(tx, request.productCode) : [];
    const firstPrice = !!request && !product?.approved.some(approved => row.state === "drafted" || approved.version < request.version);
    return { ...operation, examples, firstPrice };
  });
}

/** The request the page records: product fields from the approved basis, the fraction and instants recomputed here. */
function pageRequest(submission: PriceSubmission, basis: { billingEventRef: string; meterUnit: string; acceptanceRef: string },
  effectiveFrom: string): PriceRequest {
  const fraction = toUnitPriceFraction(submission.fenPerMinute, basis.meterUnit);
  const effectiveUntil = beijingDayEndToUtcIso(submission.effectiveUntilDate);
  if (!fraction || !effectiveUntil) refuse("price_page_input_invalid");
  requireBoundedWindow(effectiveFrom, effectiveUntil!);
  return { kind: "price_publish", productCode: submission.productCode, version: submission.version, billingEventRef: basis.billingEventRef,
    meterUnit: basis.meterUnit, acceptanceRef: basis.acceptanceRef, ...fraction, effectiveFrom, effectiveUntil,
    approvalRef: submission.approvalRef, priceLabel: APPROVED };
}

/**
 * Maker step from the page. The request is derived first; a retry with the same `clientRequestId` then finds its row by operation
 * key and reports its actual state, and changed content conflicts. Only a new request meets the version, pending and start rules.
 * The pending-duplicate check is advisory (outside the draft transaction); approval still refuses a second version.
 */
export async function submitPriceOperation(client: PrismaClient, input: { actorUserId: string; submission: unknown }) {
  const submission = parsePriceSubmission(input?.submission) ?? refuse("price_page_input_invalid");
  const evidenceRef = draftEvidenceRef(submission.clientRequestId);
  const prepared = await read(client, async tx => {
    await financeActor(tx, input.actorUserId, ["maker"]);
    // The basis is the latest approved version below the submitted one, so a retry after approval derives the same request.
    const [product] = await listApprovedPriceProducts(tx, submission.productCode);
    if (!product) refuse("price_page_product_unavailable");
    const basis = product.approved.find(price => price.version < submission.version) ?? refuse("price_page_version_stale");
    if (!(PRICE_PAGE_METER_UNITS as readonly string[]).includes(basis.meterUnit)) refuse("price_page_meter_unsupported");
    // Follow the previous end by default; a chosen day starts at its Beijing midnight.
    const from = submission.effectiveFromDate === null ? basis.effectiveUntil?.toISOString() ?? null
      : beijingDateToUtcIso(submission.effectiveFromDate);
    if (!from) refuse("price_page_effective_from_invalid");
    // Event and unit must match every approved version (window check); the acceptance reference is carried forward, not re-entered.
    const request = pageRequest(submission, basis, from!);
    const op = normalizePlatformOperation(evidenceRef, request);
    const existing = await tx.platformBillingOperation.findUnique({ where: { operationKey: op.operationKey } });
    if (existing) {
      if (existing.contentHash !== op.contentHash || existing.draftedByUserId !== input.actorUserId) {
        throw new PlatformOperationRefusal("platform_operation_conflict");
      }
      return { replay: true as const, existing };
    }
    if (submission.version !== product.latestVersion + 1) refuse("price_page_version_stale");
    const [pending] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM PlatformBillingOperation
      WHERE kind = 'price_publish' AND state = 'drafted' AND request->>'$.productCode' = ${submission.productCode}
        AND CAST(request->>'$.version' AS UNSIGNED) = ${submission.version} LIMIT 1`;
    if (pending) refuse("price_page_pending_exists");
    if (new Date(from!) <= await dbNow(tx)) refuse("price_page_effective_from_invalid");
    return { replay: false as const, request };
  });
  if (prepared.replay) return { operation: view(prepared.existing, input.actorUserId), replayed: true };
  const { operation, replayed } = await draftPlatformOperation(client, { actorUserId: input.actorUserId, evidenceRef, request: prepared.request });
  // Another maker's row with the same id and content can appear after the preflight; the core compares content only.
  if (operation.draftedByUserId !== input.actorUserId) throw new PlatformOperationRefusal("platform_operation_conflict");
  return { operation: view(operation, input.actorUserId), replayed };
}

export type DecidePriceOperationInput = { actorUserId: string; operationId: string; decision: "approve" | "reject"; contentHash: string;
  reasonCode?: PriceRejectReason; reauthenticate?: PriceReauthentication };

/**
 * Checker step from the page. Read-only checks first, in this order: the row, the reviewer's own earlier identical decision (its
 * receipt, no reauthentication, even after the start passed), pending, digest, own draft, checker grant, and for an approval a bounded
 * end time and a start still ahead. Then one reauthentication, then the core, which repeats its checks and refuses a start at or before
 * the approval inside its transaction.
 */
export async function decidePriceOperation(client: PrismaClient, input: DecidePriceOperationInput) {
  const fields = { decision: input?.decision, contentHash: input?.contentHash, ...(input?.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }) };
  const decision = parsePriceDecision(fields) ?? refuse("price_page_input_invalid");
  const approve = decision.decision === "approve";
  const checked = await read(client, async tx => {
    const row = await priceRow(tx, await financeActor(tx, input.actorUserId, ["maker", "checker"]), input.operationId);
    const ref = reviewEvidenceRef(row.id, decision.decision, decision.decision === "reject" ? decision.reasonCode : undefined);
    if (row.state === (approve ? "applied" : "rejected") && row.reviewedByUserId === input.actorUserId && row.reviewEvidenceRef === ref) {
      if (decision.contentHash !== row.contentHash) refuse("price_page_content_mismatch");
      return { replay: true as const, receipt: row };
    }
    if (row.state !== "drafted") throw new PlatformOperationRefusal("platform_operation_not_pending");
    const content = canonical(row);
    if (!content || content.contentHash !== row.contentHash || decision.contentHash !== row.contentHash) refuse("price_page_content_mismatch");
    if (row.draftedByUserId === input.actorUserId) throw new PlatformOperationRefusal("platform_operation_self_review_forbidden");
    await financeActor(tx, input.actorUserId, ["checker"]);
    if (approve) {
      const { effectiveFrom, effectiveUntil } = content!.request;
      if (effectiveUntil === null) refuse("price_page_until_required");
      requireBoundedWindow(effectiveFrom, effectiveUntil!); // an operator draft has not met the page's submit rules
      if (new Date(effectiveFrom) <= await dbNow(tx)) throw new SpendGrantRefusal("price_effective_time_passed");
    }
    return { replay: false as const, row, request: content!.request, ref };
  });
  if (checked.replay) return { operation: view(checked.receipt, input.actorUserId), replayed: true };
  if (approve) {
    const result = input.reauthenticate ? await input.reauthenticate() : "reauthentication_required";
    if (result !== "verified") refuse(result === "password_invalid" || result === "rate_limited" ? result : "reauthentication_required");
  }
  const { operation, replayed } = await reviewPlatformOperation(client, { actorUserId: input.actorUserId, evidenceRef: checked.row.evidenceRef,
    request: checked.request, decision: decision.decision, reviewEvidenceRef: checked.ref, requireFutureEffectiveFrom: approve });
  return { operation: view(operation, input.actorUserId), replayed };
}
