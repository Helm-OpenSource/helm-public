import { expect, it } from "vitest";
import { allocateCharge, meteredUnits } from "./allocation";

it("rounds the complete meter once and conserves personal, released and sponsored amounts", () => {
  const n = BigInt;
  expect(meteredUnits(n(61000 + 59000), n(60000))).toBe(n(2));
  expect(meteredUnits(n(210000), n(60000))).toBe(n(4));
  expect(meteredUnits(n(180001), n(60000))).toBe(n(4));
  expect(() => meteredUnits(n(1), n(0))).toThrow();
  const args = { gross: n(140), held: n(105), available: n(0), ceiling: n(140), confirmedShortfall: true };
  expect(allocateCharge({ ...args, held: n(175) })).toMatchObject({ personal: n(140), released: n(35), company: n(0) });
  expect(allocateCharge(args)).toMatchObject({ personal: n(105), company: n(35) });
  expect(allocateCharge({ ...args, available: n(12) })).toMatchObject({ state: "pending" });
  expect(allocateCharge({ ...args, available: n(12), supplementLimit: n(12) })).toMatchObject({ personal: n(117), company: n(23) });
  expect(allocateCharge({ ...args, ceiling: n(105) })).toEqual({ state: "pending", reason: "hard_limit" });
  expect(allocateCharge({ ...args, confirmedShortfall: false })).toMatchObject({ state: "pending" });
});
