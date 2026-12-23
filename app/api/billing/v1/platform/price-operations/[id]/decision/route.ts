import { handlePricePageRequest } from "@/lib/billing/platform/price-page-http";
import { pricePageDeps } from "@/lib/billing/platform/price-page-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Approve (with the session user's password) or reject (with a fixed reason) one pending approved-price operation.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handlePricePageRequest(request, { kind: "decide", id: (await params).id }, pricePageDeps());
}
