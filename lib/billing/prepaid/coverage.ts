import "server-only";
import { chargeFenForQuantity, type BillingPriceRow } from "../grants/price-grants";
import { BillingReject } from "../reservations/reservations";
import type { PrepaidBound } from "./contract";

const zero = BigInt(0), one = BigInt(1), two = BigInt(2);

export function coveredQuantity(
  price: Pick<BillingPriceRow, "unitPriceFenNumerator" | "unitPriceDenominator">,
  limit: bigint, cash: bigint, budget: bigint, coverage: PrepaidBound["coverage"],
) {
  const { unitPriceFenNumerator: n, unitPriceDenominator: d } = price;
  if (n <= zero || d <= zero) throw new BillingReject("grant_charge_zero");
  const available = cash < budget ? cash : budget;
  const reason = cash < budget ? "insufficient_funds" : "limit_exceeded";
  if (available <= zero) throw new BillingReject(reason);
  // Round once per line. half_up(n*q/d) <= available iff 2*n*q < (2*available + 1)*d.
  const affordable = ((two * available + one) * d - one) / (two * n);
  if (affordable === zero || (coverage !== "up_to" && affordable < limit)) throw new BillingReject(reason);
  const quantity = affordable < limit ? affordable : limit;
  if (chargeFenForQuantity(price, quantity) === zero) throw new BillingReject("grant_charge_zero");
  return quantity;
}
