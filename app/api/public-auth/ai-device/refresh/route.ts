import { handleAiDevicePairRequest } from "@/lib/ai-device/device-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleAiDevicePairRequest("refresh", request);
}
