/**
 * Billing V1 approved-price page helpers (pure; no server-only import so the page and its tests share them, as topup-page.ts).
 * The server always recomputes the stored fraction and instants from these; it never accepts a client-computed fraction. Charges
 * for example quantities need `chargeFenForQuantity`, which is server-only, so the service computes them.
 */
export const PRICE_PAGE_METER_UNITS = ["minute", "second"] as const;
/** Fixed reasons only: both evidence references are ASCII and immutable, so a rejection carries a code, never free text. */
export const PRICE_REJECT_REASONS = ["wrong_price", "wrong_dates", "wrong_basis", "duplicate_submission", "effective_time_passed",
  "missing_end_date", "other"] as const;
export type PriceRejectReason = (typeof PRICE_REJECT_REASONS)[number];
/** The whole page input. The actor comes from the session; evidence references are derived, never submitted. */
export type PriceSubmission = { productCode: string; version: number; fenPerMinute: string; effectiveFromDate: string | null;
  effectiveUntilDate: string; approvalRef: string; clientRequestId: string };
export type PriceDecision = { decision: "approve"; contentHash: string } |
  { decision: "reject"; contentHash: string; reasonCode: PriceRejectReason };

const ZERO = BigInt(0), TEN = BigInt(10), SIXTY = BigInt(60);
const DAY_MS = 86_400_000, BEIJING_OFFSET_MS = 8 * 3_600_000; // Asia/Shanghai is fixed UTC+8 (no DST), as billingPeriodKeys
const SUBMISSION_FIELDS = ["approvalRef", "clientRequestId", "effectiveFromDate", "effectiveUntilDate", "fenPerMinute", "productCode", "version"];
const CLIENT_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{15,63}$/;
const CONTENT_HASH = /^[a-f0-9]{64}$/;

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const sameKeys = (value: object, keys: string[]) => Object.keys(value).sort().join(",") === keys.join(",");
const gcd = (a: bigint, b: bigint): bigint => (b === ZERO ? a : gcd(b, a % b));

/** Fen per minute, at most 7 integer digits and 4 decimals, above 0; reduced so `1.5` and `1.50` store the same fraction. */
export function parseFenPerMinute(text: string) {
  const match = typeof text === "string" ? /^(0|[1-9][0-9]{0,6})(?:\.([0-9]{1,4}))?$/.exec(text) : null;
  if (!match) return null;
  const decimals = match[2] ?? "";
  const numerator = BigInt(match[1] + decimals), denominator = TEN ** BigInt(decimals.length);
  if (numerator === ZERO) return null;
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

/** The stored unit price for the product's meter unit: per minute as entered, per second one sixtieth of it. */
export function toUnitPriceFraction(fenPerMinute: string, meterUnit: string) {
  const price = parseFenPerMinute(fenPerMinute);
  if (!price || !(PRICE_PAGE_METER_UNITS as readonly string[]).includes(meterUnit)) return null;
  const numerator = price.numerator, denominator = meterUnit === "second" ? price.denominator * SIXTY : price.denominator;
  const divisor = gcd(numerator, denominator);
  return { unitPriceFenNumerator: (numerator / divisor).toString(), unitPriceDenominator: (denominator / divisor).toString() };
}

function beijingMidnightMs(date: string) {
  if (typeof date !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) return null;
  const utc = Date.parse(`${date}T00:00:00.000Z`);
  // Date.parse rolls impossible days over in some engines; the round trip keeps only real calendar days.
  if (Number.isNaN(utc) || new Date(utc).toISOString().slice(0, 10) !== date || date < "0001-01-01") return null;
  return utc - BEIJING_OFFSET_MS;
}
/** 00:00 Beijing time of `YYYY-MM-DD`, as the ISO-8601 UTC string the operation parser round-trips. */
export function beijingDateToUtcIso(date: string) {
  const ms = beijingMidnightMs(date);
  return ms === null ? null : new Date(ms).toISOString();
}
/** 24:00 Beijing time of `YYYY-MM-DD` (intervals are half-open, so the last day is included). */
export function beijingDayEndToUtcIso(date: string) {
  const ms = beijingMidnightMs(date);
  return ms === null ? null : new Date(ms + DAY_MS).toISOString();
}
/** `YYYY-MM-DD HH:mm` in Beijing time, independent of the browser's or server's time zone. */
export function formatBeijing(iso: string) {
  return new Date(Date.parse(iso) + BEIJING_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

export const draftEvidenceRef = (clientRequestId: string) => `web-draft:${clientRequestId}`;
export const reviewEvidenceRef = (operationId: string, decision: "approve" | "reject", reason?: PriceRejectReason) =>
  decision === "approve" ? `web-review:${operationId}:approve` : `web-review:${operationId}:reject:${reason}`;
export function rejectReasonOf(ref: string | null) {
  const reason = ref ? /^web-review:[^:]+:reject:([a-z_]+)$/.exec(ref)?.[1] : undefined;
  return reason && (PRICE_REJECT_REASONS as readonly string[]).includes(reason) ? (reason as PriceRejectReason) : null;
}

/** Closed submission body: any other field (an actor, an evidence reference, a computed fraction) refuses the whole body. */
export function parsePriceSubmission(raw: unknown): PriceSubmission | null {
  if (!plainObject(raw) || !sameKeys(raw, SUBMISSION_FIELDS)) return null;
  const { productCode, version, fenPerMinute, effectiveFromDate, effectiveUntilDate, approvalRef, clientRequestId } = raw;
  if (typeof productCode !== "string" || !Number.isSafeInteger(version) || (version as number) < 1 ||
      typeof fenPerMinute !== "string" || !parseFenPerMinute(fenPerMinute) ||
      (effectiveFromDate !== null && (typeof effectiveFromDate !== "string" || beijingMidnightMs(effectiveFromDate) === null)) ||
      typeof effectiveUntilDate !== "string" || beijingMidnightMs(effectiveUntilDate) === null ||
      typeof approvalRef !== "string" || approvalRef.length < 1 || approvalRef.length > 191 ||
      typeof clientRequestId !== "string" || !CLIENT_REQUEST_ID.test(clientRequestId)) return null;
  return { productCode, version: version as number, fenPerMinute, effectiveFromDate, effectiveUntilDate, approvalRef, clientRequestId };
}

/** Closed decision body (the password, when a route takes one, is removed before this). */
export function parsePriceDecision(raw: unknown): PriceDecision | null {
  if (!plainObject(raw) || typeof raw.contentHash !== "string" || !CONTENT_HASH.test(raw.contentHash)) return null;
  if (raw.decision === "approve" && sameKeys(raw, ["contentHash", "decision"])) return { decision: "approve", contentHash: raw.contentHash };
  if (raw.decision === "reject" && sameKeys(raw, ["contentHash", "decision", "reasonCode"]) &&
      (PRICE_REJECT_REASONS as readonly unknown[]).includes(raw.reasonCode)) {
    return { decision: "reject", contentHash: raw.contentHash, reasonCode: raw.reasonCode as PriceRejectReason };
  }
  return null;
}
