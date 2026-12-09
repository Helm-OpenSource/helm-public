import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { handleAiDeviceWebsiteRequest } from "@/lib/ai-device/website-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleAiDeviceWebsiteRequest(request, async () => {
    const session = await getCurrentWorkspaceSessionOrNull();
    return session ? { authSessionId: session.authSessionId, userId: session.user.id } : null;
  });
}
