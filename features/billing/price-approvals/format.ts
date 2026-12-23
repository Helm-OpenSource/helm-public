/**
 * Display-only helpers for the approved-price page (client-safe). They never compute a charge: example amounts come from the
 * server, which applies the core's rounding. Everything here is exact (BigInt) or says it cannot be shown exactly.
 */
const ZERO = BigInt(0), TEN = BigInt(10), SIXTY = BigInt(60), HUNDRED = BigInt(100);
const DAY_MS = 86_400_000, BEIJING_OFFSET_MS = 8 * 3_600_000;

/** `n/d` as a decimal when it terminates within `maxPlaces`, otherwise null (the page then shows the fraction itself). */
export function fractionDecimal(n: bigint, d: bigint, maxPlaces = 6): string | null {
  if (d <= ZERO || n < ZERO) return null;
  const whole = n / d;
  let rest = n % d, digits = "";
  while (rest !== ZERO && digits.length < maxPlaces) { rest *= TEN; digits += (rest / d).toString(); rest %= d; }
  if (rest !== ZERO) return null;
  return digits ? `${whole}.${digits}` : whole.toString();
}

/** A stored unit price (per minute or per second) as fen and yuan per minute; null for units the page does not convert. */
export function perMinuteFen(numerator: string, denominator: string, meterUnit: string) {
  if (meterUnit !== "minute" && meterUnit !== "second") return null;
  const n = BigInt(numerator) * (meterUnit === "second" ? SIXTY : BigInt(1)), d = BigInt(denominator);
  return { fen: fractionDecimal(n, d), yuan: fractionDecimal(n, d * HUNDRED, 8) };
}

/** `YYYY-MM-DD HH:mm` Beijing time of a server-given instant, or null when it is not one (never throws while rendering). */
export function beijingText(iso: string | null | undefined) {
  const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ") : null;
}

/** Same bound as the service (3 x 366 days): an approved window can be neither shortened nor withdrawn. */
export const MAX_PRICE_WINDOW_MS = 3 * 366 * DAY_MS;
export function priceWindowTooLong(price: { effectiveFrom: string; effectiveUntil: string | null }) {
  return price.effectiveUntil !== null && Date.parse(price.effectiveUntil) - Date.parse(price.effectiveFrom) > MAX_PRICE_WINDOW_MS;
}

/** Whole fen as yuan with two decimals. */
export function yuanTextOfFen(fen: string) {
  if (!/^-?[0-9]+$/.test(fen)) return null;
  const value = BigInt(fen), sign = value < ZERO ? "-" : "", abs = value < ZERO ? -value : value;
  return `${sign}${abs / HUNDRED}.${(abs % HUNDRED).toString().padStart(2, "0")}`;
}

/** The Beijing calendar day `days` after the one containing `nowMs`. */
export function beijingDayAfter(nowMs: number, days: number) {
  return new Date(nowMs + BEIJING_OFFSET_MS + days * DAY_MS).toISOString().slice(0, 10);
}
