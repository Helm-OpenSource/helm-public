import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { getPlayerCoachQueue } from "@/lib/helm-v2/runtime-upgrade";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/player-coach/queue:GET");
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") await requireCurrentUser();
  const workspace = caller.kind === "business_action" ? caller.workspace : await getCurrentWorkspace();
  const data = await getPlayerCoachQueue(workspace.id);
  return Response.json({ success: true, data });
}
