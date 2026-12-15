import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";
import { handleBusinessActionWebsiteRequest } from "@/lib/ai-device/website-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleBusinessActionWebsiteRequest(request, async () => {
    const session = await getCurrentWorkspaceSessionOrNull();
    return session ? { authSessionId: session.authSessionId, userId: session.user.id } : null;
  });
}
