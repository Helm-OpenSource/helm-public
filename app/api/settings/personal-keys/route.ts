import { handlePersonalKeyWebsiteRequest } from "@/lib/ai-device/personal-key-routes";
import { getCurrentWorkspaceSessionOrNull } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handlePersonalKeyWebsiteRequest(request, async () => {
    const session = await getCurrentWorkspaceSessionOrNull();
    return session ? { authSessionId: session.authSessionId, userId: session.user.id, workspaceId: session.workspace.id } : null;
  });
}
