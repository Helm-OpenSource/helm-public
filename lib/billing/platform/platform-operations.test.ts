import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readApprovedBillingPrice } from "./approved-price";
import { parseOperationList, parsePlatformBatchArgs } from "./platform-batch";
import { normalizePlatformOperation, type PlatformOperationRequest } from "./platform-operations";

const RULING = "owner-ruling:synthetic-1";
const mode = (fromMode: string, toMode: string, workspaceId = "ws-1") =>
  ({ kind: "billing_mode", workspaceId, fromMode, toMode }) as PlatformOperationRequest;
const list = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("platform operation normalization", () => {
  it("derives a stable key from ruling, kind, workspace and mode step; the hash also covers the subject", () => {
    const onboard = (contractSubjectRef: string) => normalizePlatformOperation(RULING,
      { kind: "payer_onboard", workspaceId: "ws-1", contractSubjectRef });
    expect(onboard("subject-a").operationKey).toBe(onboard("subject-b").operationKey);
    expect(onboard("subject-a").contentHash).not.toBe(onboard("subject-b").contentHash);
    expect(normalizePlatformOperation(RULING, mode("off", "enforce")).operationKey)
      .not.toBe(normalizePlatformOperation(RULING, mode("enforce", "off")).operationKey);
    expect(normalizePlatformOperation("owner-ruling:other", mode("off", "enforce")).operationKey)
      .not.toBe(normalizePlatformOperation(RULING, mode("off", "enforce")).operationKey);
  });
  it("accepts every step between distinct modes and refuses no-ops, unknown modes and non-ASCII refs", () => {
    for (const [from, to] of [["off", "shadow"], ["shadow", "enforce"], ["off", "enforce"], ["enforce", "off"], ["enforce", "shadow"]]) {
      expect(() => normalizePlatformOperation(RULING, mode(from, to))).not.toThrow();
    }
    for (const request of [mode("off", "off"), mode("off", "live"), mode("off", "shadow", "ws 1"),
      { kind: "payer_delete", workspaceId: "ws-1" } as unknown as PlatformOperationRequest]) {
      expect(() => normalizePlatformOperation(RULING, request)).toThrow("platform_operation_input_invalid");
    }
    expect(() => normalizePlatformOperation("规划", mode("off", "shadow"))).toThrow("platform_operation_input_invalid");
  });
});

describe("price and grant normalization (E1b)", () => {
  it("preserves the planning operation key and digest and binds the exact label and evidence to review", () => {
    const entry = { kind: "price_publish", productCode: "synthetic.parse", version: 1, billingEventRef: "event:parsed",
      meterUnit: "document", acceptanceRef: "acceptance:readable", unitPriceFenNumerator: "17", unitPriceDenominator: "2",
      effectiveFrom: "2030-01-01T00:00:00.000Z", effectiveUntil: "2030-02-01T00:00:00.000Z",
      approvalRef: "approval:example", priceLabel: "planning_estimate_not_a_quote" } as const;
    const planning = normalizePlatformOperation(RULING, entry);
    expect(planning).toMatchObject({ operationKey: "pbo:price_publish:9c367f48cfe1c72e66d9078622937af1723dbad3",
      contentHash: "7f5dec6059a461d9a8f53680b0d0c29681fe599287fc1b7df18f32417eedcd1c" });
    const approved = { ...entry, priceLabel: "approved_billing_price" } as const;
    const normalized = normalizePlatformOperation(RULING, approved);
    expect(normalized.operationKey).toBe(planning.operationKey);
    expect(normalized.contentHash).not.toBe(planning.contentHash);
    const parse = (fields: object) => parseOperationList(list({ evidenceRef: RULING, entries: [{ ...approved, ...fields }] }));
    expect(parse({}).entries).toEqual([approved]);
    expect(parse({ effectiveUntil: null }).entries).toEqual([{ ...approved, effectiveUntil: null }]); // Historical list
    expect(parse({ effectiveUntil: "2030-01-01T00:00:00.001Z" }).entries).toHaveLength(1);
    for (const bad of [{ approvalRef: "" }, { approvalRef: undefined }, { priceLabel: [approved.priceLabel] },
      { effectiveUntil: undefined }, { effectiveUntil: approved.effectiveFrom }, { effectiveUntil: "2029-12-31T23:59:59.999Z" },
      { effectiveUntil: "2030-02-30T00:00:00.000Z" },
      { priceLabel: null }, { priceLabel: undefined }, { priceLabel: "__proto__" }, { reviewedByUserId: "checker" }]) {
      expect(() => parse(bad)).toThrow("platform_operation_input_invalid");
    }
  });
  const price = (extra: Record<string, unknown> = {}) => ({ kind: "price_publish", productCode: "robot-call", version: 1,
    billingEventRef: "service-billing-event-v1:robot_call_minute", meterUnit: "minute", acceptanceRef: "acceptance:connected-call",
    unitPriceFenNumerator: "35", unitPriceDenominator: "1", effectiveFrom: "2026-11-01T00:00:00.000Z", effectiveUntil: null,
    approvalRef: "owner-ruling:planning", priceLabel: "planning_estimate_not_a_quote", ...extra }) as PlatformOperationRequest;
  it("keys a price by product and version, hashes the price, and refuses zero, malformed amounts, times and labels", () => {
    expect(normalizePlatformOperation(RULING, price()).operationKey).toBe(normalizePlatformOperation(RULING, price({ unitPriceFenNumerator: "40" })).operationKey);
    expect(normalizePlatformOperation(RULING, price()).contentHash).not.toBe(normalizePlatformOperation(RULING, price({ unitPriceFenNumerator: "40" })).contentHash);
    expect(() => normalizePlatformOperation(RULING, price({ unitPriceFenNumerator: "0" }))).toThrow("price_zero_refused");
    for (const extra of [{ unitPriceFenNumerator: "0.35" }, { unitPriceDenominator: "0" }, { effectiveFrom: "2026-11-01" },
      { priceLabel: "final" }, { meterUnit: "Minute" }, { effectiveUntil: "2026-10-01T00:00:00.000Z" }]) {
      expect(() => normalizePlatformOperation(RULING, price(extra))).toThrow("platform_operation_input_invalid");
    }
  });
  it("keys a grant by workspace, product and price version", () => {
    const grant = (priceVersion: number, perChargeLimitFen = "3500") => ({ kind: "spend_grant", workspaceId: "ws-1", productCode: "robot-call",
      priceVersion, validFrom: "2026-11-01T00:00:00.000Z", validUntil: "2027-11-01T00:00:00.000Z", perChargeLimitFen,
      dailyLimitFen: "5000000", monthlyLimitFen: "100000000" }) as PlatformOperationRequest;
    expect(normalizePlatformOperation(RULING, grant(1)).operationKey).toBe(normalizePlatformOperation(RULING, grant(1, "100")).operationKey);
    expect(normalizePlatformOperation(RULING, grant(1)).operationKey).not.toBe(normalizePlatformOperation(RULING, grant(2)).operationKey);
    expect(() => normalizePlatformOperation(RULING, grant(0))).toThrow("platform_operation_input_invalid");
    expect(() => normalizePlatformOperation(RULING, grant(1, "-1"))).toThrow("platform_operation_input_invalid");
  });
});

describe("approved price lookup", () => {
  it("checks event and unit syntax before any query, including on a catalog miss", async () => {
    const query = vi.fn().mockResolvedValue([]);
    const client = { $queryRaw: query } as unknown as Prisma.TransactionClient;
    const input = { productCode: "synthetic.parse", at: new Date(), quantity: BigInt(1),
      billingEventRef: "A.:/-_" + "1".repeat(185), meterUnit: "a" + "_2".repeat(15) + "b" };
    for (const billingEventRef of [undefined, null, 1, ["event"], "", ":event", "event name", input.billingEventRef + "x"]) {
      await expect(readApprovedBillingPrice(client, { ...input, billingEventRef } as typeof input)).rejects.toThrow("price_input_invalid");
    }
    for (const meterUnit of [undefined, null, 1, ["page"], "", "Page", "1page", "a-b", input.meterUnit + "x"]) {
      await expect(readApprovedBillingPrice(client, { ...input, meterUnit } as typeof input)).rejects.toThrow("price_input_invalid");
    }
    expect(query).not.toHaveBeenCalled();
    await expect(readApprovedBillingPrice(client, input)).rejects.toThrow("price_version_not_effective");
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("operation list and arguments", () => {
  it("accepts only a read-only price-check with a UTC instant and whole quantity", () => {
    const base = ["--command=price-check", "--list-file=price.json", "--actor-user-id=operator"];
    const at = "--at=2030-01-02T00:00:00.000Z";
    const valid = [...base, at, "--quantity=3"];
    expect(parsePlatformBatchArgs(valid)).toMatchObject({ command: "price-check", quantity: "3" });
    for (const args of [base, [...base, at], [...base, "--at=2030-02-30T00:00:00.000Z", "--quantity=3"],
      [...valid, "--apply"], [...valid, "--confirm-enforce"], [...valid, "--decision=approve"],
      [...base, at, "--quantity=1.5"], [...base, at, "--quantity=0"], [...base, at, "--quantity=9007199254740992"],
      ["--command=draft", ...valid.slice(1)]]) {
      expect(parsePlatformBatchArgs(args)).toHaveProperty("invalid");
    }
  });
  it("hashes the exact bytes and refuses extra fields, duplicates and empty lists", () => {
    const value = { evidenceRef: RULING, entries: [mode("off", "enforce"), mode("off", "enforce", "ws-2")] };
    const parsed = parseOperationList(list(value));
    expect(parsed.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(parseOperationList(Buffer.from(JSON.stringify(value, null, 2))).sha256).not.toBe(parsed.sha256);
    for (const bad of [{ ...value, note: "x" }, { evidenceRef: RULING, entries: [] },
      { evidenceRef: RULING, entries: [mode("off", "enforce"), mode("off", "enforce")] },
      { evidenceRef: RULING, entries: [{ ...mode("off", "enforce"), payerAccountId: "p" }] }, "{"]) {
      expect(() => parseOperationList(typeof bad === "string" ? Buffer.from(bad) : list(bad))).toThrow("platform_operation_input_invalid");
    }
  });
  it("is dry run unless --apply carries the list sha, and review needs a decision and evidence", () => {
    const base = ["--command=draft", "--list-file=l.json", "--actor-user-id=u1"];
    expect(parsePlatformBatchArgs(base)).toMatchObject({ apply: false, listSha: null, planSha: null, confirmEnforce: false });
    expect(parsePlatformBatchArgs([...base, "--apply"])).toEqual({ invalid: "apply_requires_list_and_plan_sha" });
    expect(parsePlatformBatchArgs([...base, "--apply", "--list-sha=ab"])).toEqual({ invalid: "apply_requires_list_and_plan_sha" });
    expect(parsePlatformBatchArgs([...base, "--apply", "--list-sha=ab", "--plan-sha=cd"])).toMatchObject({ apply: true, listSha: "ab", planSha: "cd" });
    expect(parsePlatformBatchArgs([...base, "--decision=approve"])).toEqual({ invalid: "review_arguments_invalid" });
    expect(parsePlatformBatchArgs([...base, "--force"])).toEqual({ invalid: "unknown_argument" });
    expect(parsePlatformBatchArgs([...base, "--apply", "--apply", "--list-sha=ab", "--plan-sha=cd"])).toEqual({ invalid: "duplicate_argument" });
    const review = ["--command=review", "--list-file=l.json", "--actor-user-id=u2"];
    expect(parsePlatformBatchArgs(review)).toEqual({ invalid: "review_arguments_invalid" });
    expect(parsePlatformBatchArgs([...review, "--decision=approve", "--review-evidence-ref=r1", "--confirm-enforce"]))
      .toMatchObject({ decision: "approve", reviewEvidenceRef: "r1", confirmEnforce: true });
  });
});
