import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { handleUnifiedWebsiteRequest } from "@/lib/ai-device/unified-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleUnifiedWebsiteRequest(request, async () => {
    const session = await getCurrentWorkspaceSessionOrNull();
    return session ? { authSessionId: session.authSessionId, userId: session.user.id } : null;
  });
}
