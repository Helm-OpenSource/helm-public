import { handleUnifiedPairRequest } from "@/lib/ai-device/unified-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleUnifiedPairRequest("cancel", request);
}
