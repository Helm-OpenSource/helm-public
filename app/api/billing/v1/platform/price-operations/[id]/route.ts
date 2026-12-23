import { handlePricePageRequest } from "@/lib/billing/platform/price-page-http";
import { pricePageDeps } from "@/lib/billing/platform/price-page-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One approved-price operation as stored, with example charges computed by the server.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handlePricePageRequest(request, { kind: "read", id: (await params).id }, pricePageDeps());
}
