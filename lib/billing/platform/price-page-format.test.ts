import { describe, expect, it } from "vitest";
import { beijingDateToUtcIso, beijingDayEndToUtcIso, draftEvidenceRef, formatBeijing, parseFenPerMinute, parsePriceDecision,
  parsePriceSubmission, PRICE_REJECT_REASONS, rejectReasonOf, reviewEvidenceRef, toUnitPriceFraction } from "./price-page-format";

const submission = { productCode: "synthetic.call", version: 2, fenPerMinute: "12.5", effectiveFromDate: null,
  effectiveUntilDate: "2031-03-31", approvalRef: "pricing-basis:synthetic-1", clientRequestId: "0f8e7d6c-5b4a-4321-9abc-def012345678" };
const roundTrips = (iso: string) => new Date(iso).toISOString() === iso;

describe("price page unit price conversion", () => {
  it("reads at most four decimals of fen per minute into one reduced fraction", () => {
    expect(parseFenPerMinute("12")).toEqual({ numerator: BigInt(12), denominator: BigInt(1) });
    expect(parseFenPerMinute("12.5")).toEqual({ numerator: BigInt(25), denominator: BigInt(2) });
    expect(parseFenPerMinute("0.0001")).toEqual({ numerator: BigInt(1), denominator: BigInt(10000) });
    // One price, one stored form: a retry typed with trailing zeros must hash the same.
    expect(parseFenPerMinute("12.50")).toEqual(parseFenPerMinute("12.5"));
    expect(parseFenPerMinute("12.5000")).toEqual(parseFenPerMinute("12.5"));
  });
  it("refuses zero, negatives, five decimals, exponents, full-width digits, padding and overlong input", () => {
    for (const text of ["0", "0.0", "0.0000", "-1", "-0.5", "1.23456", "1e2", "1E2", "１２", "12 ", " 12", "+12", "012", ".5", "5.",
      "1,5", "", "12345678", "9".repeat(40), "0x10", "Infinity", "NaN"]) {
      expect(parseFenPerMinute(text), text).toBeNull();
    }
    expect(parseFenPerMinute(12 as unknown as string)).toBeNull();
  });
  it("keeps per-minute prices as they are and divides per-second prices by sixty; other units are not supported", () => {
    expect(toUnitPriceFraction("12.5", "minute")).toEqual({ unitPriceFenNumerator: "25", unitPriceDenominator: "2" });
    expect(toUnitPriceFraction("12.5", "second")).toEqual({ unitPriceFenNumerator: "5", unitPriceDenominator: "24" });
    expect(toUnitPriceFraction("6", "second")).toEqual({ unitPriceFenNumerator: "1", unitPriceDenominator: "10" });
    expect(toUnitPriceFraction("0.0001", "second")).toEqual({ unitPriceFenNumerator: "1", unitPriceDenominator: "600000" });
    for (const unit of ["document", "page", "hour", "Minute", ""]) expect(toUnitPriceFraction("12", unit)).toBeNull();
    expect(toUnitPriceFraction("0", "minute")).toBeNull();
  });
});

describe("price page Beijing dates", () => {
  it("maps a calendar day to its Beijing midnight and the next one, in a form the operation parser accepts", () => {
    expect(beijingDateToUtcIso("2031-01-01")).toBe("2030-12-31T16:00:00.000Z");
    expect(beijingDayEndToUtcIso("2031-01-01")).toBe("2031-01-01T16:00:00.000Z");
    expect(beijingDayEndToUtcIso("2031-12-31")).toBe("2031-12-31T16:00:00.000Z");
    expect(beijingDateToUtcIso("2032-02-29")).toBe("2032-02-28T16:00:00.000Z");
    expect(beijingDayEndToUtcIso("2032-02-29")).toBe("2032-02-29T16:00:00.000Z");
    for (const iso of [beijingDateToUtcIso("2031-06-30"), beijingDayEndToUtcIso("2031-06-30")]) expect(roundTrips(iso!)).toBe(true);
  });
  it("refuses impossible or loosely written days", () => {
    for (const text of ["2031-02-29", "2031-13-01", "2031-00-10", "2031-1-1", "20310101", "2031-01-01T00:00", " 2031-01-01", "", "0000-01-01"]) {
      expect(beijingDateToUtcIso(text), text).toBeNull();
      expect(beijingDayEndToUtcIso(text), text).toBeNull();
    }
  });
  it("formats a stored instant in Beijing time regardless of the host time zone", () => {
    expect(formatBeijing("2030-12-31T16:00:00.000Z")).toBe("2031-01-01 00:00");
    expect(formatBeijing("2031-01-01T15:59:00.000Z")).toBe("2031-01-01 23:59");
  });
});

describe("price page request bodies and references", () => {
  it("accepts exactly the submission fields", () => {
    expect(parsePriceSubmission(submission)).toEqual(submission);
    expect(parsePriceSubmission({ ...submission, effectiveFromDate: "2031-01-01" })).toMatchObject({ effectiveFromDate: "2031-01-01" });
  });
  it("refuses any actor, evidence or review field and any other extra or missing field", () => {
    for (const extra of ["actorUserId", "draftedByUserId", "reviewedByUserId", "evidenceRef", "reviewEvidenceRef", "batchRef",
      "unitPriceFenNumerator", "unitPriceDenominator", "meterUnit", "billingEventRef", "acceptanceRef", "priceLabel", "kind"]) {
      expect(parsePriceSubmission({ ...submission, [extra]: "x" }), extra).toBeNull();
    }
    const { clientRequestId: _omitted, ...missing } = submission;
    expect(parsePriceSubmission(missing)).toBeNull();
    for (const value of [null, [], "x", Object.assign(Object.create({ injected: 1 }), submission)]) {
      expect(parsePriceSubmission(value)).toBeNull();
    }
  });
  it("refuses malformed submission values", () => {
    for (const change of [{ version: 0 }, { version: 1.5 }, { version: "2" }, { fenPerMinute: "0" }, { fenPerMinute: 12 },
      { effectiveFromDate: "2031-02-30" }, { effectiveUntilDate: null }, { effectiveUntilDate: "tomorrow" },
      { clientRequestId: "short" }, { clientRequestId: "web-draft:../x-0000000000000" }, { clientRequestId: "a".repeat(65) },
      { approvalRef: "" }, { approvalRef: "a".repeat(192) }, { productCode: 1 }]) {
      expect(parsePriceSubmission({ ...submission, ...change }), JSON.stringify(change)).toBeNull();
    }
  });
  it("accepts an approval without a reason and a rejection with exactly one listed reason", () => {
    const contentHash = "a".repeat(64);
    expect(parsePriceDecision({ decision: "approve", contentHash })).toEqual({ decision: "approve", contentHash });
    for (const reasonCode of PRICE_REJECT_REASONS) {
      expect(parsePriceDecision({ decision: "reject", contentHash, reasonCode })).toEqual({ decision: "reject", contentHash, reasonCode });
    }
    for (const body of [{ decision: "approve", contentHash, reasonCode: "other" }, { decision: "reject", contentHash },
      { decision: "reject", contentHash, reasonCode: "free text" }, { decision: "apply", contentHash },
      { decision: "approve", contentHash: "A".repeat(64) }, { decision: "approve", contentHash, actorUserId: "u" },
      { decision: "approve", contentHash, reviewEvidenceRef: "r" }, { decision: "approve", contentHash, password: "p" }]) {
      expect(parsePriceDecision(body), JSON.stringify(body)).toBeNull();
    }
  });
  it("derives fixed evidence references that the operation reference rule accepts and that read back their reason", () => {
    const rule = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/;
    expect(draftEvidenceRef(submission.clientRequestId)).toBe(`web-draft:${submission.clientRequestId}`);
    expect(reviewEvidenceRef("cmop1abc", "approve")).toBe("web-review:cmop1abc:approve");
    for (const reason of PRICE_REJECT_REASONS) {
      const ref = reviewEvidenceRef("cmop1abc", "reject", reason);
      expect(ref).toBe(`web-review:cmop1abc:reject:${reason}`);
      expect(ref).toMatch(rule);
      expect(rejectReasonOf(ref)).toBe(reason);
    }
    expect(draftEvidenceRef(submission.clientRequestId)).toMatch(rule);
    for (const ref of [null, "review:synthetic", "web-review:cmop1abc:approve", "web-review:cmop1abc:reject:unknown"]) {
      expect(rejectReasonOf(ref)).toBeNull();
    }
  });
});
