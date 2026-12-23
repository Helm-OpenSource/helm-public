import "server-only";
import { Prisma, type BillingPriceVersion } from "@prisma/client";
import { MAX_FEN } from "../funds/money";
import { assertPriceMeter, chargeFenForQuantity, matchesApprovedPriceRequest, normalizePriceVersion, SpendGrantRefusal } from "../grants/price-grants";

// Follow both immutable links. An unrelated operation referencing this version, an actor string alone,
// or a reviewed planning estimate must never supply an approved price. The operation id is a primary key.
const approvedSource = Prisma.sql`
  FROM BillingPriceVersion v
  JOIN PlatformBillingOperation o ON o.id = SUBSTRING_INDEX(v.createdBy, ':', -1)
    AND CAST(v.createdBy AS BINARY) = CAST(CONCAT('SYSTEM:platform-op:', o.id) AS BINARY)
    AND o.resultRef = v.id AND o.kind = 'price_publish' AND o.state = 'applied'
    AND o.request->>'$.priceLabel' = 'approved_billing_price'
    AND v.scopeKind = 'workspace'`;

/** Called before the review commits, under the product lock. Use a current read, even under repeatable read.
 * `requireFutureEffectiveFrom` (page approvals) also refuses a start at or before this transaction's database time: use before
 * approval is refused anyway, so such a version could never be used from its start. */
export async function assertApprovedPriceWindow(tx: Prisma.TransactionClient, price: BillingPriceVersion,
  options: { requireFutureEffectiveFrom?: boolean } = {}) {
  const [{ now }] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`;
  if (price.effectiveUntil && price.effectiveUntil <= now) throw new SpendGrantRefusal("price_version_not_effective");
  if (options.requireFutureEffectiveFrom === true && price.effectiveFrom <= now) throw new SpendGrantRefusal("price_effective_time_passed");
  const [conflict] = await tx.$queryRaw<Array<{ billingEventRef: string; meterUnit: string }>>`
    SELECT v.billingEventRef, v.meterUnit ${approvedSource}
    WHERE v.productId = ${price.productId} AND v.id <> ${price.id}
      AND (CAST(v.billingEventRef AS BINARY) <> CAST(${price.billingEventRef} AS BINARY)
        OR v.meterUnit <> ${price.meterUnit}
        OR ((v.effectiveUntil IS NULL OR v.effectiveUntil > ${price.effectiveFrom})
          AND (${price.effectiveUntil} IS NULL OR v.effectiveFrom < ${price.effectiveUntil})))
    LIMIT 1 FOR SHARE`;
  if (conflict) {
    const drift = conflict.billingEventRef !== price.billingEventRef || conflict.meterUnit !== price.meterUnit;
    throw new SpendGrantRefusal(drift ? "price_meter_mismatch" : "price_window_overlap");
  }
}

/** Products with at least one approved price, through the same source as the window check: approved versions newest first, and
 * the highest version of any label, which the next version must follow. A display and prefill read only; review re-checks all. */
export async function listApprovedPriceProducts(client: Prisma.TransactionClient, productCode?: string) {
  const rows = await client.$queryRaw<Array<BillingPriceVersion & { productCode: string; latestVersion: number | bigint }>>`
    SELECT v.*, p.code AS productCode, (SELECT MAX(x.version) FROM BillingPriceVersion x WHERE x.productId = v.productId) AS latestVersion
    ${approvedSource} JOIN BillingProduct p ON p.id = v.productId
    ${productCode === undefined ? Prisma.empty : Prisma.sql`WHERE p.code = ${productCode}`} ORDER BY p.code, v.version DESC`;
  const products = new Map<string, { productCode: string; latestVersion: number; approved: BillingPriceVersion[] }>();
  for (const { productCode: code, latestVersion, ...price } of rows) {
    const entry = products.get(code) ?? { productCode: code, latestVersion: Number(latestVersion), approved: [] };
    entry.approved.push(price);
    products.set(code, entry);
  }
  return [...products.values()];
}

export type ApprovedBillingPriceInput = {
  productCode: string; billingEventRef: string; meterUnit: string; at: Date; quantity: bigint;
} & ({ priceVersionId: string; priceContentHash: string } | { priceVersionId?: never; priceContentHash?: never });

type ReviewedPrice = BillingPriceVersion & {
  productCode: string; operationId: string; request: Prisma.JsonValue; evidenceRef: string;
  draftedByUserId: string; reviewedByUserId: string | null; reviewedAt: Date | null; reviewEvidenceRef: string | null;
};

/** Server-only, read-only line calculation. The caller supplies the trusted meter and time, never the rate.
 * Check uniqueness before comparing the historical pin: a pin must not conceal ambiguity or select a fallback. */
export async function readApprovedBillingPrice(client: Prisma.TransactionClient, input: ApprovedBillingPriceInput) {
  if (!input || typeof input.productCode !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(input.productCode) ||
      !(input.at instanceof Date) || !Number.isFinite(input.at.getTime()) || typeof input.quantity !== "bigint" ||
      input.quantity <= BigInt(0) || input.quantity > MAX_FEN) throw new SpendGrantRefusal("price_input_invalid");
  assertPriceMeter(input);
  const [price, other] = await client.$queryRaw<ReviewedPrice[]>`
    SELECT v.*, p.code AS productCode, o.id AS operationId, o.request, o.evidenceRef,
      o.draftedByUserId, o.reviewedByUserId, o.reviewedAt, o.reviewEvidenceRef
    ${approvedSource} JOIN BillingProduct p ON p.id = v.productId
    WHERE p.code = ${input.productCode} AND v.effectiveFrom <= ${input.at}
      AND (v.effectiveUntil IS NULL OR v.effectiveUntil > ${input.at}) LIMIT 2`;
  if (!price) throw new SpendGrantRefusal("price_version_not_effective");
  if (other) throw new SpendGrantRefusal("price_window_overlap");
  if (!price.reviewedAt || price.reviewedAt > input.at || !price.evidenceRef || !price.reviewEvidenceRef ||
      !price.draftedByUserId || !price.reviewedByUserId || price.draftedByUserId === price.reviewedByUserId) {
    throw new SpendGrantRefusal("price_approval_required");
  }
  if (price.billingEventRef !== input.billingEventRef || price.meterUnit !== input.meterUnit) {
    throw new SpendGrantRefusal("price_meter_mismatch");
  }
  if ((input.priceVersionId !== undefined || input.priceContentHash !== undefined) &&
      (price.id !== input.priceVersionId || price.contentHash !== input.priceContentHash)) {
    throw new SpendGrantRefusal("price_version_mismatch");
  }
  const { productCode, version, billingEventRef, meterUnit, acceptanceRef, unitPriceFenNumerator, unitPriceDenominator,
    effectiveFrom, effectiveUntil, approvalRef, operationId, evidenceRef, reviewEvidenceRef, reviewedAt } = price;
  const rate = { productCode, version, billingEventRef, meterUnit, acceptanceRef, approvalRef, priceLabel: "approved_billing_price",
    unitPriceFenNumerator, unitPriceDenominator, effectiveFrom, effectiveUntil } as const;
  const normalized = normalizePriceVersion({ ...rate, scopeKind: "workspace", actor: { type: "SYSTEM", ref: `platform-op:${operationId}` } });
  if (!matchesApprovedPriceRequest(price.request, rate) || normalized.contentHash !== price.contentHash ||
      price.currency !== "CNY" || price.rounding !== "half_up" || unitPriceFenNumerator <= BigInt(0)) {
    throw new SpendGrantRefusal("price_approval_required");
  }
  return { ...rate, productId: price.productId, priceVersionId: price.id, priceContentHash: price.contentHash,
    operationId, evidenceRef, reviewEvidenceRef, reviewedAt, currency: price.currency, rounding: price.rounding,
    chargeFen: chargeFenForQuantity(price, input.quantity) };
}
