import { auditedBusinessActionRead, resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { getRuntimeCacheHealth } from "@/lib/helm-v2/runtime-upgrade";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/cache-health:GET");
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "business_action") {
    return auditedBusinessActionRead(caller, () => getRuntimeCacheHealth(caller.workspace.id));
  }
  await requireCurrentUser();
  const workspace = await getCurrentWorkspace();
  const data = await getRuntimeCacheHealth(workspace.id);

  return Response.json({ success: true, data });
}
