import { handleBusinessActionDeviceRequest } from "@/lib/ai-device/business-action-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleBusinessActionDeviceRequest("refresh", request);
}
