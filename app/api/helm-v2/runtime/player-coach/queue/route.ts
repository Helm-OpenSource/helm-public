import { Prisma, WorkspaceRole } from "@prisma/client";
import {
  businessActionNotFound,
  businessActionUnavailable,
  refuseBusinessActionRole,
  resolveBusinessActionCaller,
} from "@/lib/ai-device/business-action-caller";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getPlayerCoachQueue, getPlayerCoachQueueReferences } from "@/lib/helm-v2/runtime-upgrade";

export async function GET(request: Request) {
  const caller = await resolveBusinessActionCaller(request, "helm-v2/runtime/player-coach/queue:GET");
  if (caller.kind === "refused") return caller.response;
  if (caller.kind === "browser") {
    await requireCurrentUser();
    const workspace = await getCurrentWorkspace();
    const data = await getPlayerCoachQueue(workspace.id);
    return Response.json({ success: true, data });
  }

  try {
    const result = await db.$transaction(async (client) => {
      // Read standing and briefs from the same snapshot, after the initial route admission.
      const member = await resolveBusinessActionCaller(request, caller.route, { client });
      if (member.kind === "refused") return member.response;
      if (member.kind === "browser") return businessActionNotFound();
      if (member.membership.role !== WorkspaceRole.OWNER && member.membership.role !== WorkspaceRole.ADMIN) return member;
      const data = await getPlayerCoachQueueReferences(client, member.workspace.id);
      return Response.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return result instanceof Response ? result : refuseBusinessActionRole(result);
  } catch {
    return businessActionUnavailable();
  }
}
