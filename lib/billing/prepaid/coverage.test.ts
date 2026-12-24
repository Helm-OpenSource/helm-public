import { describe, expect, it } from "vitest";
import { MAX_FEN } from "../funds/money";
import { chargeFenForQuantity } from "../grants/price-grants";
import { coveredQuantity } from "./coverage";

const rate = { unitPriceFenNumerator: BigInt(17), unitPriceDenominator: BigInt(2) };
const limit = BigInt(4);

describe("prepaid quantity coverage", () => {
  it("caps a flexible line at the tightest constraint, never shrinking fixed work", () => {
    expect(coveredQuantity(rate, limit, BigInt(34), BigInt(34), "fixed")).toBe(limit);
    for (const [cash, budget, reason] of [[33, 34, "insufficient_funds"], [34, 33, "limit_exceeded"]] as const) {
      expect(coveredQuantity(rate, limit, BigInt(cash), BigInt(budget), "up_to")).toBe(BigInt(3));
      expect(() => coveredQuantity(rate, limit, BigInt(cash), BigInt(budget), "fixed")).toThrow(reason);
    }
    expect(coveredQuantity(rate, limit, MAX_FEN, MAX_FEN, "up_to")).toBe(limit);
  });

  it("matches round-once half-up at exact ties, including fractional fen and large integers", () => {
    for (const [n, d] of [[1, 3], [1, 2], [17, 2], [3, 1]]) {
      const price = { unitPriceFenNumerator: BigInt(n), unitPriceDenominator: BigInt(d) };
      for (let cap = 1; cap <= 40; cap++) {
        const max = BigInt(10);
        let q = max;
        while (q > BigInt(0) && chargeFenForQuantity(price, q) > BigInt(cap)) q--;
        const read = () => coveredQuantity(price, max, BigInt(cap), MAX_FEN, "up_to");
        if (q === BigInt(0)) expect(read).toThrow("insufficient_funds");
        else expect(read()).toBe(q);
      }
    }
    expect(coveredQuantity(rate, MAX_FEN, MAX_FEN, MAX_FEN, "up_to")).toBe(MAX_FEN * BigInt(2) / BigInt(17));
  });

  it("refuses non-positive rates, zero-priced lines and exhausted or overcommitted accounts", () => {
    for (const price of [{ ...rate, unitPriceFenNumerator: BigInt(0) }, { ...rate, unitPriceDenominator: BigInt(0) }]) {
      expect(() => coveredQuantity(price, limit, MAX_FEN, MAX_FEN, "fixed")).toThrow("grant_charge_zero");
    }
    expect(() => coveredQuantity({ ...rate, unitPriceDenominator: MAX_FEN }, limit, MAX_FEN, MAX_FEN, "up_to")).toThrow("grant_charge_zero");
    for (const amount of [BigInt(0), BigInt(-1)]) {
      expect(() => coveredQuantity(rate, limit, amount, MAX_FEN, "up_to")).toThrow("insufficient_funds");
      expect(() => coveredQuantity(rate, limit, MAX_FEN, amount, "up_to")).toThrow("limit_exceeded");
    }
  });
});
