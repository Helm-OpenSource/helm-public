import { handlePricePageRequest } from "@/lib/billing/platform/price-page-http";
import { pricePageDeps } from "@/lib/billing/platform/price-page-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Approved-price page: list (with the caller's roles and the products open to a new version) and submit. Gate, origin, session
// and body rules live in price-page-http.ts.
export function GET(request: Request) {
  return handlePricePageRequest(request, { kind: "list" }, pricePageDeps());
}

export function POST(request: Request) {
  return handlePricePageRequest(request, { kind: "submit" }, pricePageDeps());
}
